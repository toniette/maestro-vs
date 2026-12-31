import { describe, expect, it } from "vitest";
import {
  DSP_ABI_VERSION,
  MASTER_IDX,
  MASTER_PARAM_COUNT,
  STRIP_IDX,
  STRIP_PARAM_COUNT,
} from "../../generated/dspContract";
import {
  DEFAULT_MASTER_ORDER,
  DEFAULT_TRACK_INSERT_ORDER,
  applySimpleMasterEqBandGain,
  applySimpleTrackEqBandGain,
  applySimpleTrackMacro,
  computeTrackReverbSendLinear,
  createDefaultMasterChain,
  createDefaultTrackDsp,
  getDefaultPolishTuneHz,
  isMasterSectionCustomized,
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

    // Legacy reversed 2-element order expands losslessly
    const reversedMaster = normalizeMasterChain({
      ...legacyMaster,
      master_order: ["multiband", "eq"] as unknown as ReturnType<
        typeof createDefaultMasterChain
      >["master_order"],
    });
    expect(reversedMaster.master_order).toEqual(["tape", "multiband", "buscomp", "eq"]);
  });

  it("serializes exact v8 wire arrays for Track (53) and Master (65) with fixed 18dB/oct slopes, EQ saturation, Polimento controls + Tune, and per-stage auto makeup", () => {
    expect(DSP_ABI_VERSION).toBe(8);
    expect(STRIP_PARAM_COUNT).toBe(53);
    expect(MASTER_PARAM_COUNT).toBe(65);

    const track = createDefaultTrackDsp();
    track.insert_order = ["comp", "gate", "eq", "polish"];
    track.eq.lpf_hz = 12000;
    track.eq.hpf_slope = "lr24";
    track.eq.lpf_slope = "12db";
    track.eq.sat_drive = 0.6;
    track.eq.sat_mode = "tube";
    track.eq.bands[0].gain_db = 18;
    track.eq.bands[0].filter_type = "low_shelf";
    track.eq.bands[1].gain_db = -18;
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
    expect(tArr[STRIP_IDX.EQ_HPF_SLOPE]).toBe(3); // fixed 18 dB/oct
    expect(tArr[STRIP_IDX.EQ_LPF_SLOPE]).toBe(3); // fixed 18 dB/oct
    expect(tArr[STRIP_IDX.EQ_SAT_DRIVE]).toBe(0.6);
    expect(tArr[STRIP_IDX.EQ_SAT_MODE]).toBe(0);
    expect(tArr[STRIP_IDX.EQ_B1_DB]).toBe(18);
    expect(tArr[STRIP_IDX.EQ_B2_DB]).toBe(-18);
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

    // Body / Punch / De-Harsh activate DSP & mark Polimento customized independently
    const bodyOnly = createDefaultTrackDsp();
    bodyOnly.enabled = true;
    bodyOnly.polish.enabled = true;
    bodyOnly.polish.body = 0.5;
    expect(isTrackDspActive(bodyOnly)).toBe(true);
    expect(isTrackSectionCustomized(bodyOnly, "polish")).toBe(true);
    expect(isTrackSectionCustomized(createDefaultTrackDsp(), "polish")).toBe(false);

    // Independent Room send works even when Amount = 0
    const roomOnly = createDefaultTrackDsp();
    roomOnly.enabled = true;
    roomOnly.polish = { enabled: true, amount: 0, reverb_send_override: 0.25, auto_makeup: true };
    expect(computeTrackReverbSendLinear(roomOnly, "guitar")).toBeCloseTo(0.25, 5);
    const amountOnly = applySimpleTrackMacro(createDefaultTrackDsp(), { polish: 0.8 });
    expect(computeTrackReverbSendLinear(amountOnly, "guitar")).toBe(0);

    // Simple EQ accepts ±18 dB on both Track and Master
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, 18).eq.bands[0].gain_db).toBe(18);
    expect(applySimpleTrackEqBandGain(createDefaultTrackDsp(), 0, -18).eq.bands[0].gain_db).toBe(-18);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, 18).eq.bands[3].gain_db).toBe(18);
    expect(applySimpleMasterEqBandGain(createDefaultMasterChain(), 3, -18).eq.bands[3].gain_db).toBe(-18);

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
    master.eq.sat_drive = 0.45;
    master.eq.sat_mode = "transistor";
    master.eq.bands[2].filter_type = "notch";
    const mArr = masterChainToFloat64Array(master);
    expect(mArr.length).toBe(65);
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
    expect(mArr[MASTER_IDX.EQ_HPF_SLOPE]).toBe(3); // fixed 18 dB/oct
    expect(mArr[MASTER_IDX.EQ_LPF_SLOPE]).toBe(3); // fixed 18 dB/oct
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
  });
});
