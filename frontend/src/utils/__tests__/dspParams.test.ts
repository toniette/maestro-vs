import { describe, expect, it } from "vitest";
import {
  DSP_ABI_VERSION,
  MASTER_IDX,
  MASTER_PARAM_COUNT,
  STRIP_IDX,
  STRIP_PARAM_COUNT,
} from "../../generated/dspContract";
import {
  stepEqSlope,
  cycleEqSlope,
  canonicalEqSlope,
  DEFAULT_MASTER_ORDER,
  DEFAULT_TRACK_INSERT_ORDER,
  applySimpleMasterEqBandGain,
  applySimpleMasterMacro,
  applySimpleTrackEqBandGain,
  applySimpleTrackMacro,
  computeTrackReverbSendLinear,
  createDefaultMasterChain,
  createDefaultTrackDsp,
  deriveSimpleMasterValues,
  deriveSimpleTrackValues,
  getDefaultPolishTuneHz,
  isBusCompScHpfEnabled,
  isEqHpfEnabled,
  isEqLpfEnabled,
  isEqSatEnabled,
  isMasterSectionCustomized,
  isTapeMonoBassEnabled,
  isTrackDspActive,
  isTrackSectionCustomized,
  masterChainToFloat64Array,
  normalizeMasterChain,
  normalizeTrackDsp,
  resetMasterChainSection,
  resetTrackDspSection,
  trackDspToFloat64Array,
} from "../dspParams";

describe("dspParams v2 (4-band EQ, insert reordering, section reset, legacy migration)", () => {
  it("migrates legacy Track EQ and Master EQ losslessly without losing gains or frequencies", () => {
    const legacyTrack = normalizeTrackDsp({
      enabled: true,
      polish: { enabled: false, amount: 0 },
      eq: {
        enabled: true,
        hpf_hz: 90,
        low_db: 2.5,
        mid_hz: 450,
        mid_db: -3.0,
        mid_q: 2.2,
        high_db: 1.5,
      } as unknown as ReturnType<typeof createDefaultTrackDsp>["eq"],
      gate: createDefaultTrackDsp().gate,
      comp: createDefaultTrackDsp().comp,
    });
    expect(legacyTrack.insert_order).toEqual(DEFAULT_TRACK_INSERT_ORDER);
    expect(legacyTrack.eq.hpf_hz).toBe(90);
    expect(legacyTrack.eq.lpf_hz).toBe(20000);
    expect(legacyTrack.eq.bands[0].gain_db).toBe(2.5);
    expect(legacyTrack.eq.bands[1]).toEqual({
      hz: 450,
      gain_db: -3.0,
      q: 2.2,
      filter_type: "bell",
    });
    expect(legacyTrack.eq.bands[3].gain_db).toBe(1.5);

    const legacyMaster = normalizeMasterChain({
      enabled: true,
      eq: {
        enabled: true,
        low_cut_hz: 35,
        tilt_db: 2.0,
        low_db: 1.0,
        high_db: -0.5,
      } as unknown as ReturnType<typeof createDefaultMasterChain>["eq"],
      mb_enabled: false,
      mb_f_low_hz: 200,
      mb_f_high_hz: 2500,
      band_low: createDefaultMasterChain().band_low,
      band_mid: createDefaultMasterChain().band_mid,
      band_high: createDefaultMasterChain().band_high,
      limiter_enabled: false, // must be forced true when Master is enabled
      limiter_ceiling_dbtp: -1.0,
      max_boost_db: 6.0,
    });
    expect(legacyMaster.master_order).toEqual(DEFAULT_MASTER_ORDER);
    expect(legacyMaster.tape?.enabled).toBe(false);
    expect(legacyMaster.bus_comp?.enabled).toBe(false);
    expect(legacyMaster.limiter_enabled).toBe(true);
    expect(legacyMaster.eq.hpf_hz).toBe(35);
    expect(legacyMaster.eq.lpf_hz).toBe(20000);
    expect(legacyMaster.eq.bands[0].gain_db).toBeCloseTo(0.0, 4);
    expect(legacyMaster.eq.bands[3].gain_db).toBeCloseTo(0.5, 4);
    // Legacy 3-band -> 4-band migration fills mb_f_mid_hz geometrically and clones band_high_mid
    expect(legacyMaster.mb_f_low_hz).toBe(200);
    expect(legacyMaster.mb_f_mid_hz).toBe(Math.round(Math.sqrt(200 * 2500)));
    expect(legacyMaster.mb_f_high_hz).toBe(2500);
    expect(legacyMaster.band_high_mid).toEqual(legacyMaster.band_mid);

    // Legacy reversed 2-element order expands losslessly
    const reversedMaster = normalizeMasterChain({
      ...legacyMaster,
      master_order: ["multiband", "eq"] as unknown as ReturnType<
        typeof createDefaultMasterChain
      >["master_order"],
    });
    expect(reversedMaster.master_order).toEqual(["tape", "multiband", "buscomp", "eq"]);
  });

  it("serializes exact v9 wire arrays for Track (53) and Master (71) with fixed 18dB/oct slopes, EQ saturation, Polimento controls + Tune, 4-band multiband, and per-stage auto makeup", () => {
    expect(DSP_ABI_VERSION).toBe(9);
    expect(STRIP_PARAM_COUNT).toBe(53);
    expect(MASTER_PARAM_COUNT).toBe(71);

    const track = createDefaultTrackDsp();
    track.insert_order = ["comp", "gate", "eq", "polish"];
    track.eq.lpf_enabled = true;
    track.eq.lpf_hz = 12000;
    track.eq.hpf_slope = "lr24";
    track.eq.lpf_slope = "12db";
    track.eq.sat_enabled = true;
    track.eq.sat_drive = 0.6;
    track.eq.sat_mode = "tube";
    track.eq.bands[0].gain_db = 24;
    track.eq.bands[0].filter_type = "low_shelf";
    track.eq.bands[1].gain_db = -24;
    track.eq.bands[1].filter_type = "notch";
    track.eq.bands[3].filter_type = "high_shelf";
    track.polish.auto_makeup = false;
    track.polish.tune_hz = 2400;
    track.polish.body = 0.6;
    track.polish.punch = -0.4;
    track.polish.de_harsh = 0.5;
    track.comp.auto_makeup = false;
    const tArr = trackDspToFloat64Array(track, "guitar");
    expect(tArr.length).toBe(53);
    expect(tArr[STRIP_IDX.EQ_LPF_HZ]).toBe(12000);
    expect(tArr[STRIP_IDX.EQ_HPF_SLOPE]).toBe(4); // lr24 canonicalized to 24 dB/oct
    expect(tArr[STRIP_IDX.EQ_LPF_SLOPE]).toBe(1); // 12 dB/oct
    expect(tArr[STRIP_IDX.EQ_SAT_DRIVE]).toBe(0.6);
    expect(tArr[STRIP_IDX.EQ_SAT_MODE]).toBe(0);
    expect(tArr[STRIP_IDX.EQ_B1_DB]).toBe(24);
    expect(tArr[STRIP_IDX.EQ_B2_DB]).toBe(-24);
    expect(tArr[STRIP_IDX.EQ_B1_TYPE]).toBe(1);
    expect(tArr[STRIP_IDX.EQ_B2_TYPE]).toBe(3);
    expect(tArr[STRIP_IDX.EQ_B3_TYPE]).toBe(0);
    expect(tArr[STRIP_IDX.EQ_B4_TYPE]).toBe(2);
    expect(tArr[STRIP_IDX.POLISH_AUTO_MAKEUP]).toBe(0);
    expect(tArr[STRIP_IDX.POLISH_BODY]).toBe(0.6);
    expect(tArr[STRIP_IDX.POLISH_PUNCH]).toBe(-0.4);
    expect(tArr[STRIP_IDX.POLISH_DEHARSH]).toBe(0.5);
    expect(tArr[STRIP_IDX.POLISH_TUNE_HZ]).toBe(2400);
    expect(getDefaultPolishTuneHz("vocals")).toBe(4000);
    expect(trackDspToFloat64Array(createDefaultTrackDsp(), "vocals")[STRIP_IDX.POLISH_TUNE_HZ]).toBe(0);
    expect(tArr[STRIP_IDX.EQ_AUTO_MAKEUP]).toBe(1);
    expect(tArr[STRIP_IDX.COMP_AUTO_MAKEUP]).toBe(0);
    expect(tArr[STRIP_IDX.ORDER_SLOT_0]).toBe(3);
    expect(tArr[STRIP_IDX.ORDER_SLOT_1]).toBe(2);
    expect(tArr[STRIP_IDX.ORDER_SLOT_2]).toBe(1);
    expect(tArr[STRIP_IDX.ORDER_SLOT_3]).toBe(0);

    // Body / Punch / De-Harsh activate DSP & remain Básico (not flagged customized)
    const bodyOnly = createDefaultTrackDsp();
    bodyOnly.enabled = true;
    bodyOnly.polish.enabled = true;
    bodyOnly.polish.body = 0.5;
    expect(isTrackDspActive(bodyOnly)).toBe(true);
    expect(isTrackSectionCustomized(bodyOnly, "polish")).toBe(false);
    expect(isTrackSectionCustomized(createDefaultTrackDsp(), "polish")).toBe(false);

    // Independent Room send works even when Amount = 0
    const roomOnly = createDefaultTrackDsp();
    roomOnly.enabled = true;
    roomOnly.polish = { enabled: true, amount: 0, reverb_send_override: 0.25, auto_makeup: true };
    expect(computeTrackReverbSendLinear(roomOnly, "guitar")).toBeCloseTo(0.25, 5);
    const amountOnly = applySimpleTrackMacro(createDefaultTrackDsp(), { polish: 0.8 });
    expect(computeTrackReverbSendLinear(amountOnly, "guitar")).toBe(0);

    // Simple EQ accepts ±24 dB on both Track and Master and clamps beyond ±24 dB
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, 24).eq.bands[0].gain_db).toBe(24);
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, -24).eq.bands[0].gain_db).toBe(-24);
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, 30).eq.bands[0].gain_db).toBe(24);
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, -30).eq.bands[0].gain_db).toBe(-24);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, 24).eq.bands[3].gain_db).toBe(24);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, -24).eq.bands[3].gain_db).toBe(-24);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, 30).eq.bands[3].gain_db).toBe(24);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, -30).eq.bands[3].gain_db).toBe(-24);

    const master = createDefaultMasterChain();
    master.enabled = true;
    master.limiter_enabled = false;
    master.master_order = ["multiband", "buscomp", "eq", "tape"];
    master.tape = {
      enabled: true,
      drive: 0.55,
      tone: 0.2,
      width: 1.25,
      mono_bass_hz: 140,
      auto_makeup: true,
    };
    master.bus_comp = {
      enabled: true,
      threshold_db: -15,
      ratio: 4.0,
      attack_ms: 10,
      release_ms: 120,
      makeup_db: 2.0,
      sc_hpf_hz: 110,
      mix: 0.65,
      auto_makeup: false,
    };
    master.mb_auto_makeup = true;
    master.eq.hpf_slope = "24db";
    master.eq.lpf_slope = "lr12";
    master.eq.sat_enabled = true;
    master.eq.sat_drive = 0.45;
    master.eq.sat_mode = "transistor";
    master.eq.bands[2].filter_type = "notch";
    const mArr = masterChainToFloat64Array(master);
    expect(mArr.length).toBe(71);
    expect(mArr[MASTER_IDX.LIMITER_ENABLED]).toBe(1);
    expect(mArr[MASTER_IDX.ORDER_SLOT_0]).toBe(3);
    expect(mArr[MASTER_IDX.ORDER_SLOT_1]).toBe(2);
    expect(mArr[MASTER_IDX.ORDER_SLOT_2]).toBe(1);
    expect(mArr[MASTER_IDX.ORDER_SLOT_3]).toBe(0);
    expect(mArr[MASTER_IDX.TAPE_ENABLED]).toBe(1);
    expect(mArr[MASTER_IDX.TAPE_DRIVE]).toBe(0.55);
    expect(mArr[MASTER_IDX.STEREO_WIDTH]).toBe(1.25);
    expect(mArr[MASTER_IDX.MONO_BASS_HZ]).toBe(140);
    expect(mArr[MASTER_IDX.BUS_COMP_ENABLED]).toBe(1);
    expect(mArr[MASTER_IDX.BUS_COMP_RATIO]).toBe(4.0);
    expect(mArr[MASTER_IDX.BUS_COMP_SC_HPF_HZ]).toBe(110);
    expect(mArr[MASTER_IDX.BUS_COMP_MIX]).toBe(0.65);
    expect(mArr[MASTER_IDX.EQ_HPF_SLOPE]).toBe(4); // 24 dB/oct
    expect(mArr[MASTER_IDX.EQ_LPF_SLOPE]).toBe(1); // lr12 canonicalized to 12 dB/oct
    expect(mArr[MASTER_IDX.EQ_SAT_DRIVE]).toBe(0.45);
    expect(mArr[MASTER_IDX.EQ_SAT_MODE]).toBe(1);
    expect(mArr[MASTER_IDX.EQ_B3_TYPE]).toBe(3);
    expect(mArr[MASTER_IDX.TAPE_AUTO_MAKEUP]).toBe(1);
    expect(mArr[MASTER_IDX.EQ_AUTO_MAKEUP]).toBe(1);
    expect(mArr[MASTER_IDX.BUS_COMP_AUTO_MAKEUP]).toBe(0);
    expect(mArr[MASTER_IDX.MB_AUTO_MAKEUP]).toBe(1);
  });

  it("resets individual sections while preserving insert_order and keeps Master limiter protected", () => {
    const t = createDefaultTrackDsp();
    t.enabled = true;
    t.insert_order = ["gate", "eq", "comp", "polish"];
    t.eq.enabled = true;
    t.eq.hpf_hz = 120;
    t.eq.bands[2].gain_db = 4;
    t.gate.enabled = true;
    t.gate.threshold_db = -30;

    const afterGateReset = resetTrackDspSection(t, "gate");
    expect(afterGateReset.insert_order).toEqual(["gate", "eq", "comp", "polish"]);
    expect(afterGateReset.gate.enabled).toBe(false);
    expect(afterGateReset.gate.threshold_db).toBe(-48);
    expect(afterGateReset.eq.enabled).toBe(true);
    expect(afterGateReset.eq.hpf_hz).toBe(120);

    const m = createDefaultMasterChain();
    m.enabled = true;
    m.master_order = ["multiband", "tape", "buscomp", "eq"];
    m.tape!.enabled = true;
    m.tape!.drive = 0.7;
    m.bus_comp!.enabled = true;
    m.bus_comp!.threshold_db = -18;
    m.limiter_ceiling_dbtp = -2.5;
    m.max_boost_db = 8.0;
    const afterLimReset = resetMasterChainSection(m, "limiter");
    expect(afterLimReset.master_order).toEqual(["multiband", "tape", "buscomp", "eq"]);
    expect(afterLimReset.limiter_enabled).toBe(true);
    expect(afterLimReset.limiter_ceiling_dbtp).toBe(-1.0);
    expect(afterLimReset.max_boost_db).toBe(8.0);
    expect(afterLimReset.tape?.drive).toBe(0.7);
    expect(afterLimReset.bus_comp?.threshold_db).toBe(-18);

    const afterTapeReset = resetMasterChainSection(afterLimReset, "tape");
    expect(afterTapeReset.tape?.enabled).toBe(false);
    expect(afterTapeReset.tape?.drive).toBe(0.25);
    expect(afterTapeReset.bus_comp?.enabled).toBe(true);

    const afterBusReset = resetMasterChainSection(afterTapeReset, "buscomp");
    expect(afterBusReset.bus_comp?.enabled).toBe(false);
    expect(afterBusReset.bus_comp?.threshold_db).toBe(-12);
  });

  it("preserves custom Advanced Freq/Q and dynamics sub-params when moving Simple knobs (Decision 3)", () => {
    const t = createDefaultTrackDsp();
    t.enabled = true;
    t.eq.enabled = true;
    t.eq.bands[1] = { hz: 530, gain_db: -2, q: 3.1, filter_type: "low_shelf" };
    t.comp.enabled = true;
    t.comp.attack_ms = 25;
    t.comp.ratio = 6;
    expect(isTrackSectionCustomized(t, "eq")).toBe(true);
    expect(isTrackSectionCustomized(t, "comp")).toBe(true);

    const tEq = applySimpleTrackEqBandGain(t, 1, 3.5);
    expect(tEq.eq.bands[1]).toEqual({
      hz: 530,
      gain_db: 3.5,
      q: 3.1,
      filter_type: "low_shelf",
    });

    // Notch keeps EQ active even at 0 dB gain
    const tNotch = createDefaultTrackDsp();
    tNotch.eq.bands[2].filter_type = "notch";
    expect(isTrackSectionCustomized(tNotch, "eq")).toBe(true);
    expect(applySimpleTrackEqBandGain(tNotch, 2, 0).eq.enabled).toBe(true);

    const tDyn = applySimpleTrackMacro(tEq, { dynamics: 0.5 });
    expect(tDyn.comp.attack_ms).toBe(25);
    expect(tDyn.comp.ratio).toBe(6);

    const m = createDefaultMasterChain();
    m.enabled = true;
    m.eq.enabled = true;
    m.eq.bands[2] = { hz: 2150, gain_db: 1.0, q: 2.5, filter_type: "notch" };
    expect(isMasterSectionCustomized(m, "eq")).toBe(true);
    const mEq = applySimpleMasterEqBandGain(m, 2, -1.5);
    expect(mEq.eq.bands[2]).toEqual({
      hz: 2150,
      gain_db: -1.5,
      q: 2.5,
      filter_type: "notch",
    });

    // Moving only EQ Freq (Básico) must NOT trigger customized badge
    const freqOnly = createDefaultTrackDsp();
    freqOnly.enabled = true;
    freqOnly.eq.enabled = true;
    freqOnly.eq.bands[0].hz = 165;
    expect(isTrackSectionCustomized(freqOnly, "eq")).toBe(false);

    // Dragging Básico Gate / Comp / BusComp to 0% and back preserves custom Avançado params
    const customGate = createDefaultTrackDsp();
    customGate.gate.enabled = true;
    customGate.gate.hold_ms = 95;
    customGate.gate.attack_ms = 1.5;
    const gateZero = applySimpleTrackMacro(customGate, { leakClean: 0 });
    expect(gateZero.gate.enabled).toBe(false);
    expect(isTrackSectionCustomized(gateZero, "gate")).toBe(true);
    const gateUp = applySimpleTrackMacro(gateZero, { leakClean: 0.5 });
    expect(gateUp.gate.hold_ms).toBe(95);
    expect(gateUp.gate.attack_ms).toBe(1.5);

    const customComp = createDefaultTrackDsp();
    customComp.comp.enabled = true;
    customComp.comp.peak_clamp = true;
    customComp.comp.makeup_db = 2.5;
    const compZero = applySimpleTrackMacro(customComp, { dynamics: 0 });
    expect(compZero.comp.enabled).toBe(false);
    expect(isTrackSectionCustomized(compZero, "comp")).toBe(true);
    const compUp = applySimpleTrackMacro(compZero, { dynamics: 0.4 });
    expect(compUp.comp.peak_clamp).toBe(true);
    expect(compUp.comp.makeup_db).toBe(2.5);

    const customBus = createDefaultMasterChain();
    customBus.bus_comp!.enabled = true;
    customBus.bus_comp!.ratio = 4.0;
    customBus.bus_comp!.makeup_db = 2.0;
    const busZero = applySimpleMasterMacro(customBus, { busGlue: 0 });
    expect(busZero.bus_comp!.enabled).toBe(false);
    expect(isMasterSectionCustomized(busZero, "buscomp")).toBe(true);
    const busUp = applySimpleMasterMacro(busZero, { busGlue: 0.5 });
    expect(busUp.bus_comp!.ratio).toBe(4.0);
    expect(busUp.bus_comp!.makeup_db).toBe(2.0);

    // Master tape tone / mono_bass_hz stay active when tapeWarmth goes to 0%
    const customTape = createDefaultMasterChain();
    customTape.tape!.enabled = true;
    customTape.tape!.tone = 0.4;
    customTape.tape!.mono_bass_hz = 150;
    const tapeZero = applySimpleMasterMacro(customTape, { tapeWarmth: 0 });
    expect(tapeZero.tape!.enabled).toBe(true);

    // Multiband ratio divergence across low/high marks multiband customized
    const customMb = createDefaultMasterChain();
    customMb.mb_enabled = true;
    customMb.band_low.ratio = 6.0;
    expect(isMasterSectionCustomized(customMb, "multiband")).toBe(true);
  });

  it("forces low_shelf on LF (band 0) and high_shelf on HF (band 3) in Básico EQ without marking customized", () => {
    const t = createDefaultTrackDsp();
    const tLf = applySimpleTrackEqBandGain(t, 0, 3.0);
    expect(tLf.eq.bands[0].filter_type).toBe("low_shelf");
    expect(tLf.eq.bands[0].gain_db).toBe(3.0);
    expect(isTrackSectionCustomized(tLf, "eq")).toBe(false);

    const tHf = applySimpleTrackEqBandGain(tLf, 3, -2.5);
    expect(tHf.eq.bands[3].filter_type).toBe("high_shelf");
    expect(tHf.eq.bands[3].gain_db).toBe(-2.5);
    expect(isTrackSectionCustomized(tHf, "eq")).toBe(false);

    // Mid bands (LMF/HMF) remain untouched/preserved
    expect(tHf.eq.bands[1].filter_type ?? "bell").toBe("bell");
    expect(tHf.eq.bands[2].filter_type ?? "bell").toBe("bell");

    const m = createDefaultMasterChain();
    const mLf = applySimpleMasterEqBandGain(m, 0, 2.0);
    expect(mLf.eq.bands[0].filter_type).toBe("low_shelf");
    expect(mLf.eq.bands[0].gain_db).toBe(2.0);
    expect(isMasterSectionCustomized(mLf, "eq")).toBe(false);

    const mHf = applySimpleMasterEqBandGain(mLf, 3, -1.5);
    expect(mHf.eq.bands[3].filter_type).toBe("high_shelf");
    expect(mHf.eq.bands[3].gain_db).toBe(-1.5);
    expect(isMasterSectionCustomized(mHf, "eq")).toBe(false);

    expect(mHf.eq.bands[1].filter_type ?? "bell").toBe("bell");
    expect(mHf.eq.bands[2].filter_type ?? "bell").toBe("bell");
  });

  it("preserves numeric values on disable while sending bypass sentinels on wire and inferring legacy flags", () => {
    // Legacy inference without explicit *_enabled booleans
    const legT = normalizeTrackDsp({
      enabled: true,
      polish: { enabled: false, amount: 0 },
      eq: {
        enabled: true,
        hpf_hz: 90,
        lpf_hz: 20000,
        sat_drive: 0.4,
        bands: createDefaultTrackDsp().eq.bands,
      },
      gate: createDefaultTrackDsp().gate,
      comp: createDefaultTrackDsp().comp,
    });
    expect(isEqHpfEnabled(legT.eq)).toBe(true);
    expect(isEqLpfEnabled(legT.eq)).toBe(false);
    expect(isEqSatEnabled(legT.eq)).toBe(true);

    // Explicit disable preserves exact stored values while wire sends neutral sentinels
    const t = createDefaultTrackDsp();
    t.enabled = true;
    t.eq.enabled = true;
    t.eq.hpf_hz = 120;
    t.eq.hpf_enabled = false;
    t.eq.lpf_hz = 6500;
    t.eq.lpf_enabled = false;
    t.eq.sat_drive = 0.55;
    t.eq.sat_enabled = false;
    const normT = normalizeTrackDsp(t);
    expect(normT.eq.hpf_hz).toBe(120);
    expect(normT.eq.hpf_enabled).toBe(false);
    expect(normT.eq.lpf_hz).toBe(6500);
    expect(normT.eq.lpf_enabled).toBe(false);
    expect(normT.eq.sat_drive).toBe(0.55);
    expect(normT.eq.sat_enabled).toBe(false);
    const tArr = trackDspToFloat64Array(normT, "guitar");
    expect(tArr[STRIP_IDX.EQ_HPF_HZ]).toBe(20);
    expect(tArr[STRIP_IDX.EQ_LPF_HZ]).toBe(20000);
    expect(tArr[STRIP_IDX.EQ_SAT_DRIVE]).toBe(0);
    expect(isTrackSectionCustomized(normT, "eq")).toBe(false);

    // Re-enable restores exact wire frequencies/drive
    normT.eq.hpf_enabled = true;
    normT.eq.lpf_enabled = true;
    normT.eq.sat_enabled = true;
    const tArrOn = trackDspToFloat64Array(normT, "guitar");
    expect(tArrOn[STRIP_IDX.EQ_HPF_HZ]).toBe(120);
    expect(tArrOn[STRIP_IDX.EQ_LPF_HZ]).toBe(6500);
    expect(tArrOn[STRIP_IDX.EQ_SAT_DRIVE]).toBe(0.55);

    // Master Tape Mono Bass & Bus Comp SC HPF preserve values when disabled
    const m = createDefaultMasterChain();
    m.enabled = true;
    m.tape!.enabled = true;
    m.tape!.mono_bass_hz = 140;
    m.tape!.mono_bass_enabled = false;
    m.bus_comp!.enabled = true;
    m.bus_comp!.sc_hpf_hz = 95;
    m.bus_comp!.sc_hpf_enabled = false;
    const normM = normalizeMasterChain(m);
    expect(isTapeMonoBassEnabled(normM.tape!)).toBe(false);
    expect(normM.tape!.mono_bass_hz).toBe(140);
    expect(isBusCompScHpfEnabled(normM.bus_comp!)).toBe(false);
    expect(normM.bus_comp!.sc_hpf_hz).toBe(95);
    expect(isMasterSectionCustomized(normM, "tape")).toBe(true);
    expect(isMasterSectionCustomized(normM, "buscomp")).toBe(true);
    const mArr = masterChainToFloat64Array(normM);
    expect(mArr[MASTER_IDX.MONO_BASS_HZ]).toBe(20);
    expect(mArr[MASTER_IDX.BUS_COMP_SC_HPF_HZ]).toBe(20);

    // Simple visual values never collapse to 0 when modules are disabled
    const tOff = createDefaultTrackDsp();
    tOff.polish.enabled = false;
    tOff.polish.amount = 0.65;
    tOff.eq.enabled = false;
    tOff.eq.bands[0].gain_db = 4.5;
    tOff.gate.enabled = false;
    tOff.gate.threshold_db = -45;
    tOff.comp.enabled = false;
    tOff.comp.threshold_db = -17;
    const simpleT = deriveSimpleTrackValues(tOff);
    expect(simpleT.polish).toBe(0.65);
    expect(simpleT.bandGains[0]).toBe(4.5);
    expect(simpleT.leakClean).toBeGreaterThan(0);
    expect(simpleT.dynamics).toBeGreaterThan(0);

    const mOff = createDefaultMasterChain();
    mOff.tape!.enabled = false;
    mOff.tape!.drive = 0.425;
    mOff.eq.enabled = false;
    mOff.eq.bands[3].gain_db = -3.0;
    mOff.bus_comp!.enabled = false;
    mOff.bus_comp!.threshold_db = -13;
    mOff.mb_enabled = false;
    mOff.band_mid.threshold_db = -8;
    const simpleM = deriveSimpleMasterValues(mOff);
    expect(simpleM.tapeWarmth).toBeGreaterThan(0);
    expect(simpleM.bandGains[3]).toBe(-3.0);
    expect(simpleM.busGlue).toBeGreaterThan(0);
    expect(simpleM.protection).toBeGreaterThan(0);
    // ShowPlan / EQ slope helpers: 6/12/18/24/36/48 dB/oct
    expect(canonicalEqSlope("lr12")).toBe("12db");
    expect(canonicalEqSlope("lr24")).toBe("24db");
    expect(canonicalEqSlope("36db")).toBe("36db");
    expect(canonicalEqSlope("48db")).toBe("48db");
    expect(stepEqSlope("6db", -1)).toBe("6db");
    expect(stepEqSlope("6db", 1)).toBe("12db");
    expect(stepEqSlope("12db", 1)).toBe("18db");
    expect(stepEqSlope("18db", 1)).toBe("24db");
    expect(stepEqSlope("24db", 1)).toBe("36db");
    expect(stepEqSlope("36db", 1)).toBe("48db");
    expect(stepEqSlope("48db", 1)).toBe("48db");
    expect(cycleEqSlope("48db")).toBe("6db");
    const m48 = createDefaultMasterChain();
    m48.eq.hpf_enabled = true;
    m48.eq.hpf_hz = 100;
    m48.eq.hpf_slope = "48db";
    m48.eq.lpf_enabled = true;
    m48.eq.lpf_hz = 8000;
    m48.eq.lpf_slope = "36db";
    const normM48 = normalizeMasterChain(m48);
    expect(normM48.eq.hpf_slope).toBe("48db");
    expect(normM48.eq.lpf_slope).toBe("36db");
    const m48Arr = masterChainToFloat64Array(normM48);
    expect(m48Arr[MASTER_IDX.EQ_HPF_SLOPE]).toBe(6);
    expect(m48Arr[MASTER_IDX.EQ_LPF_SLOPE]).toBe(7);
  });
});
