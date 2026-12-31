from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from maestro_engine import pipeline, server
from maestro_engine.audio_io import load_audio_stereo, save_audio_wav
from maestro_engine.dsp_models import (
    CompParams,
    EqBandParams,
    EqParams,
    GateParams,
    MasterBandParams,
    MasterBusCompParams,
    MasterChainSettings,
    MasterEqParams,
    MasterTapeParams,
    PolimentoParams,
    TrackDspSettings,
    compute_track_dsp_hash,
)
from maestro_engine.dsp_native import NativeChannelStrip, NativeMasterBus, generate_room_ir
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.loudness import measure_loudness_ebur128_files
from maestro_engine.models import ExportRequest, ProjectMap, StemTrackInfo

ROOT = Path(__file__).resolve().parent.parent.parent
WASM_PATH = ROOT / "frontend" / "public" / "wasm" / "dsp_core.wasm"


def _find_node() -> str | None:
    nvm_node = Path.home() / ".nvm" / "versions" / "node" / "v20.20.1" / "bin" / "node"
    if nvm_node.exists():
        return str(nvm_node)
    return shutil.which("node")


def _third_octave_rms_db(x: np.ndarray, sr: int) -> np.ndarray:
    """Compute RMS energy (dB) across standard 1/3-octave bands (63 Hz .. 12.5 kHz)."""
    mono = np.mean(x, axis=0).astype(np.float64)
    n = mono.size
    spec = np.abs(np.fft.rfft(mono)) ** 2
    freqs = np.fft.rfftfreq(n, d=1.0 / sr)
    centers = [63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500]
    out = []
    factor = 2.0 ** (1.0 / 6.0)
    for fc in centers:
        mask = (freqs >= fc / factor) & (freqs <= fc * factor)
        e = float(np.sum(spec[mask])) / max(1.0, float(n * n))
        out.append(10.0 * np.log10(max(e, 1e-18)))
    return np.asarray(out)


def test_wasm_vs_native_ctypes_parity(tmp_path: Path):
    node = _find_node()
    if not node or not WASM_PATH.exists():
        pytest.skip("node or dsp_core.wasm unavailable")

    sr = 48000
    n = sr * 2
    rng = np.random.default_rng(2026)
    t = np.arange(n, dtype=np.float64) / sr
    sig_l = (
        0.22 * np.sin(2.0 * np.pi * 110.0 * t)
        + 0.18 * np.sin(2.0 * np.pi * 440.0 * t)
        + 0.12 * np.sin(2.0 * np.pi * 2400.0 * t)
        + 0.08 * rng.standard_normal(n)
    ).astype(np.float32)
    sig_r = (
        0.20 * np.sin(2.0 * np.pi * 110.0 * t + 0.3)
        + 0.16 * np.sin(2.0 * np.pi * 550.0 * t)
        + 0.14 * np.sin(2.0 * np.pi * 3200.0 * t)
        + 0.08 * rng.standard_normal(n)
    ).astype(np.float32)

    strip_cfg = TrackDspSettings(
        enabled=True,
        insert_order=["comp", "eq", "gate", "polish"],
        polish=PolimentoParams(
            enabled=True,
            amount=0.65,
            body=0.55,
            punch=0.45,
            de_harsh=0.5,
            reverb_send_override=0.22,
            auto_makeup=True,
        ),
        eq=EqParams(
            enabled=True,
            hpf_hz=80.0,
            hpf_slope="18db",
            lpf_hz=12000.0,
            lpf_slope="18db",
            sat_drive=0.6,
            sat_mode="transistor",
            auto_makeup=True,
            bands=[
                EqBandParams(hz=100.0, gain_db=15.0, q=0.7, filter_type="low_shelf"),
                EqBandParams(hz=400.0, gain_db=0.0, q=2.0, filter_type="notch"),
                EqBandParams(hz=1200.0, gain_db=-24.0, q=1.4, filter_type="bell"),
                EqBandParams(hz=6500.0, gain_db=24.0, q=0.7, filter_type="high_shelf"),
            ],
        ),
        gate=GateParams(enabled=True, threshold_db=-42.0, range_db=-12.0),
        comp=CompParams(enabled=True, threshold_db=-18.0, ratio=3.5, knee_db=4.0, makeup_db=2.0, auto_makeup=False),
    )
    master_cfg = MasterChainSettings(
        enabled=True,
        master_order=["multiband", "buscomp", "eq", "tape"],
        tape=MasterTapeParams(enabled=True, drive=0.45, tone=0.25, width=1.18, mono_bass_hz=120.0, auto_makeup=True),
        eq=MasterEqParams(
            enabled=True,
            hpf_hz=30.0,
            hpf_slope="18db",
            lpf_hz=16000.0,
            lpf_slope="18db",
            sat_drive=0.5,
            sat_mode="tube",
            auto_makeup=True,
            bands=[
                EqBandParams(hz=100.0, gain_db=12.0, q=0.7, filter_type="low_shelf"),
                EqBandParams(hz=400.0, gain_db=0.0, q=1.8, filter_type="notch"),
                EqBandParams(hz=1800.0, gain_db=-24.0, q=0.8, filter_type="bell"),
                EqBandParams(hz=6500.0, gain_db=24.0, q=0.7, filter_type="high_shelf"),
            ],
        ),
        bus_comp=MasterBusCompParams(
            enabled=True,
            threshold_db=-14.0,
            ratio=2.5,
            attack_ms=10.0,
            release_ms=300.0,
            makeup_db=1.0,
            sc_hpf_hz=80.0,
            mix=0.75,
            auto_makeup=False,
        ),
        mb_enabled=True,
        mb_auto_makeup=True,
        mb_f_low_hz=160.0,
        mb_f_mid_hz=800.0,
        mb_f_high_hz=3500.0,
        band_low=MasterBandParams(threshold_db=-10.0, ratio=4.0, attack_ms=12.0, release_ms=140.0),
        band_mid=MasterBandParams(threshold_db=-10.0, ratio=4.0, attack_ms=9.0, release_ms=120.0),
        band_high_mid=MasterBandParams(threshold_db=-10.0, ratio=4.0, attack_ms=6.0, release_ms=95.0),
        band_high=MasterBandParams(threshold_db=-10.0, ratio=4.0, attack_ms=4.0, release_ms=80.0),
        limiter_enabled=True,
        limiter_ceiling_dbtp=-1.0,
    )

    # Native Python ctypes render
    with NativeChannelStrip(sr) as ns:
        ns.set_settings(strip_cfg, "guitar")
        nat_strip, _ = ns.process_stereo(np.stack([sig_l, sig_r], axis=0), block_size=128)
    with NativeMasterBus(sr) as nm:
        nm.set_settings(master_cfg)
        nat_master = nm.process_stereo_compensated(nat_strip, block_size=128)

    # Save inputs & params for Node WASM runner
    in_json = tmp_path / "wasm_in.json"
    out_l_bin = tmp_path / "wasm_out_l.f32"
    out_r_bin = tmp_path / "wasm_out_r.f32"
    in_l_bin = tmp_path / "in_l.f32"
    in_r_bin = tmp_path / "in_r.f32"
    sig_l.tofile(in_l_bin)
    sig_r.tofile(in_r_bin)
    in_json.write_text(
        json.dumps({
            "wasmPath": str(WASM_PATH),
            "sr": sr,
            "frames": n,
            "blockSize": 128,
            "stripParams": strip_cfg.to_strip_param_array("guitar"),
            "masterParams": master_cfg.to_master_param_array(),
            "inL": str(in_l_bin),
            "inR": str(in_r_bin),
            "outL": str(out_l_bin),
            "outR": str(out_r_bin),
        }),
        encoding="utf-8",
    )

    runner = tmp_path / "run_wasm.mjs"
    runner.write_text(
        """
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const bytes = fs.readFileSync(cfg.wasmPath);
const { instance } = await WebAssembly.instantiate(bytes, {});
const ex = instance.exports;
if (ex.maestro_dsp_abi_version() !== 9) throw new Error("ABI mismatch");

const inL = new Float32Array(fs.readFileSync(cfg.inL).buffer.slice(0));
const inR = new Float32Array(fs.readFileSync(cfg.inR).buffer.slice(0));
const outL = new Float32Array(cfg.frames);
const outR = new Float32Array(cfg.frames);

const allocF64 = (arr) => {
  const ptr = ex.maestro_alloc(arr.length * 8);
  new Float64Array(ex.memory.buffer, ptr, arr.length).set(arr);
  return ptr;
};
const spPtr = allocF64(cfg.stripParams);
const mpPtr = allocF64(cfg.masterParams);
const strip = ex.maestro_strip_new(cfg.sr);
const master = ex.maestro_master_new(cfg.sr);
if (ex.maestro_strip_set_params(strip, spPtr, cfg.stripParams.length) !== 0) throw new Error("strip set_params");
if (ex.maestro_master_set_params(master, mpPtr, cfg.masterParams.length) !== 0) throw new Error("master set_params");
const lat = ex.maestro_master_latency_samples(master);

const blk = cfg.blockSize;
const pIL = ex.maestro_alloc(blk * 4);
const pIR = ex.maestro_alloc(blk * 4);
const pML = ex.maestro_alloc(blk * 4);
const pMR = ex.maestro_alloc(blk * 4);
const pOL = ex.maestro_alloc(blk * 4);
const pOR = ex.maestro_alloc(blk * 4);

const total = cfg.frames + lat;
for (let pos = 0; pos < total; pos += blk) {
  const cnt = Math.min(blk, total - pos);
  const fIL = new Float32Array(ex.memory.buffer, pIL, cnt);
  const fIR = new Float32Array(ex.memory.buffer, pIR, cnt);
  fIL.fill(0); fIR.fill(0);
  const copyCnt = Math.max(0, Math.min(cnt, cfg.frames - pos));
  if (copyCnt > 0) {
    fIL.set(inL.subarray(pos, pos + copyCnt));
    fIR.set(inR.subarray(pos, pos + copyCnt));
  }
  ex.maestro_strip_process(strip, pIL, pIR, pML, pMR, cnt);
  ex.maestro_master_process(master, pML, pMR, pOL, pOR, cnt);
  const fOL = new Float32Array(ex.memory.buffer, pOL, cnt);
  const fOR = new Float32Array(ex.memory.buffer, pOR, cnt);
  for (let j = 0; j < cnt; j++) {
    const idx = pos + j - lat;
    if (idx >= 0 && idx < cfg.frames) {
      outL[idx] = fOL[j];
      outR[idx] = fOR[j];
    }
  }
}

fs.writeFileSync(cfg.outL, Buffer.from(outL.buffer));
fs.writeFileSync(cfg.outR, Buffer.from(outR.buffer));
ex.maestro_strip_free(strip);
ex.maestro_master_free(master);
""",
        encoding="utf-8",
    )
    subprocess.run([node, str(runner), str(in_json)], check=True)

    wasm_l = np.fromfile(out_l_bin, dtype=np.float32)
    wasm_r = np.fromfile(out_r_bin, dtype=np.float32)
    wasm_master = np.stack([wasm_l, wasm_r], axis=0)

    # 1) Direct sample parity (allow tiny wasm32 vs native libm rounding)
    max_abs_err = float(np.max(np.abs(wasm_master - nat_master)))
    assert max_abs_err < 1e-4, f"WASM vs native max sample diff too high: {max_abs_err}"

    # 2) 1/3-octave band RMS parity <= 0.5 dB
    band_delta = float(np.max(np.abs(_third_octave_rms_db(wasm_master, sr) - _third_octave_rms_db(nat_master, sr))))
    assert band_delta <= 0.5, f"1/3-octave RMS delta exceeded 0.5 dB: {band_delta:.4f} dB"

    # 3) Integrated LUFS parity <= 0.3 LU
    nat_wav = tmp_path / "nat.wav"
    wasm_wav = tmp_path / "wasm.wav"
    save_audio_wav(nat_wav, nat_master, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(wasm_wav, wasm_master, sr=sr, bit_depth=24, peak_limit=False)
    nat_lufs, _ = measure_loudness_ebur128_files([nat_wav])
    wasm_lufs, _ = measure_loudness_ebur128_files([wasm_wav])
    assert nat_lufs is not None and wasm_lufs is not None
    assert abs(nat_lufs - wasm_lufs) <= 0.3, f"LUFS mismatch: nat={nat_lufs} wasm={wasm_lufs}"


def test_exporter_dsp_toggle_alignment_guides_and_map_json(tmp_path: Path):
    sr = 44100
    n = sr
    pdir = tmp_path / "proj"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)

    t = np.arange(n, dtype=np.float64) / sr
    click = np.zeros((2, n), dtype=np.float32)
    click[:, :: sr // 2] = 0.7
    reg = (0.15 * np.sin(2 * np.pi * 600 * t)).astype(np.float32)
    reg = np.stack([reg, reg], axis=0)
    guitar = (0.35 * np.sin(2 * np.pi * 330 * t)).astype(np.float32)
    guitar = np.stack([guitar, guitar], axis=0)

    save_audio_wav(tdir / "click.wav", click, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "regencia.wav", reg, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "guitar.wav", guitar, sr=sr, bit_depth=24, peak_limit=False)

    dsp_cfg = {
        "guitar": TrackDspSettings(
            enabled=True,
            polish=PolimentoParams(enabled=True, amount=0.7),
            eq=EqParams(enabled=True, hpf_hz=90.0, high_db=3.0),
        )
    }
    master_cfg = MasterChainSettings(enabled=True, limiter_enabled=True, limiter_ceiling_dbtp=-1.0)
    proj = ProjectMap(
        project_id="vs_dsp_exp",
        title="DspExp",
        source_filename="a.wav",
        created_at="2026-12-30T00:00:00Z",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=1.0,
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="regencia", name="Regência", filename="regencia.wav", category="guide", color="#38bdf8"),
            StemTrackInfo(id="guitar", name="Guitarra", filename="guitar.wav", category="stem", color="#10b981"),
        ],
        track_dsp=dsp_cfg,
    )

    out_treated = tmp_path / "treated"
    _, files_t = export_project_multitrack(
        pdir,
        proj,
        ExportRequest(
            output_dir=str(out_treated),
            sample_rate=sr,
            bit_depth=24,
            apply_track_dsp=True,
            show_master_chain=master_cfg,
            global_trim_db=-6.0,
            include_tracks=["click", "regencia", "guitar"],
            as_zip=False,
        ),
    )
    out_dry = tmp_path / "dry"
    export_project_multitrack(
        pdir,
        proj,
        ExportRequest(
            output_dir=str(out_dry),
            sample_rate=sr,
            bit_depth=24,
            apply_track_dsp=False,
            show_master_chain=None,
            global_trim_db=-6.0,
            include_tracks=["click", "regencia", "guitar"],
            as_zip=False,
        ),
    )

    # 1) Guides 01_Click.wav & 02_Regencia.wav are byte-exact copies
    assert (out_treated / "01_Click.wav").read_bytes() == (tdir / "click.wav").read_bytes()
    assert (out_treated / "02_Regencia.wav").read_bytes() == (tdir / "regencia.wav").read_bytes()

    # 2) Identical sample counts across all WAVs (0-sample lag)
    lens = {sf.info(str(out_treated / f)).frames for f in files_t if f.endswith(".wav")}
    assert lens == {n}

    # 3) Treated guitar differs from dry guitar
    gt_t, _ = load_audio_stereo(out_treated / "06_Guitarra.wav", sr=sr)
    gt_d, _ = load_audio_stereo(out_dry / "06_Guitarra.wav", sr=sr)
    assert float(np.max(np.abs(gt_t - gt_d))) > 0.01

    # 4) mapa_vs.json includes track_dsp
    mapa = json.loads((out_treated / "mapa_vs.json").read_text(encoding="utf-8"))
    assert "guitar" in mapa["track_dsp"]
    assert mapa["track_dsp"]["guitar"]["polish"]["amount"] == pytest.approx(0.7)


def test_put_project_dsp_validation_and_409_lease_policies(tmp_path: Path, monkeypatch):
    projects_dir = tmp_path / "projects"
    monkeypatch.setattr(server, "PROJECTS_BASE_DIR", projects_dir)
    proj = ProjectMap(
        project_id="vs_dsp_api",
        title="DSP API",
        source_filename="a.wav",
        created_at="2026-12-30T00:00:00Z",
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#fff"),
            StemTrackInfo(id="guitar", name="Guitarra", filename="guitar.wav", category="stem", color="#0f0"),
        ],
    )
    pipeline.save_project_map(proj, base_dir=projects_dir)
    client = TestClient(server.app)

    # 400 on every guide ID (including regencia_original)
    for bad_key in ("click", "regencia", "regencia_original", "unknown_track"):
        r_bad = client.put(f"/api/projects/vs_dsp_api/dsp", json={bad_key: {"enabled": True}})
        assert r_bad.status_code == 400, f"Expected 400 for {bad_key}, got {r_bad.status_code}"

    # 422 on NaN/Inf/out-of-range
    r_oof = client.put("/api/projects/vs_dsp_api/dsp", json={"guitar": {"enabled": True, "eq": {"hpf_hz": 9999.0}}})
    assert r_oof.status_code == 422

    # 409 under BOTH 'show_mode' and 'playing' leases
    try:
        server.JOB_QUEUE.playback_guard.update_lease("c_test", True, "show_mode")
        r_show = client.put("/api/projects/vs_dsp_api/dsp", json={"guitar": {"enabled": True}})
        assert r_show.status_code == 409

        server.JOB_QUEUE.playback_guard.update_lease("c_test", True, "playing")
        r_play = client.put("/api/projects/vs_dsp_api/dsp", json={"guitar": {"enabled": True}})
        assert r_play.status_code == 409
    finally:
        server.JOB_QUEUE.playback_guard.update_lease("c_test", False, "idle")

    # 200 when idle
    payload = {"guitar": {"enabled": True, "polish": {"enabled": True, "amount": 0.5}}}
    r_ok = client.put("/api/projects/vs_dsp_api/dsp", json=payload)
    assert r_ok.status_code == 200, r_ok.text
    body = r_ok.json()
    assert body["track_dsp"]["guitar"]["polish"]["amount"] == pytest.approx(0.5)
    assert body["processed_loudness_dirty"] is True
    assert len(compute_track_dsp_hash(TrackDspSettings.model_validate(payload["guitar"]) and {"guitar": TrackDspSettings.model_validate(payload["guitar"])})) == 64

    # 422 on invalid insert_order permutation
    r_bad_order = client.put(
        "/api/projects/vs_dsp_api/dsp",
        json={"guitar": {"enabled": True, "insert_order": ["eq", "eq", "gate", "comp"]}},
    )
    assert r_bad_order.status_code == 422


def test_legacy_eq_migration_and_hash_continuity():
    # Legacy Track EqParams migration (mid_hz >= 1000 maps to band 3; < 1000 maps to band 2)
    eq_hi_mid = EqParams.model_validate({
        "enabled": True, "hpf_hz": 85.0, "low_db": 2.0, "mid_hz": 2200.0, "mid_db": -3.0, "mid_q": 1.8, "high_db": 1.5
    })
    assert eq_hi_mid.lpf_hz == 20000.0
    assert eq_hi_mid.bands[0].gain_db == pytest.approx(2.0)
    assert eq_hi_mid.bands[1].gain_db == pytest.approx(0.0)
    assert eq_hi_mid.bands[2].hz == pytest.approx(2200.0)
    assert eq_hi_mid.bands[2].gain_db == pytest.approx(-3.0)
    assert eq_hi_mid.bands[2].q == pytest.approx(1.8)
    assert eq_hi_mid.bands[3].gain_db == pytest.approx(1.5)

    # Legacy Master EqParams migration
    meq = MasterEqParams.model_validate({"enabled": True, "low_cut_hz": 35.0, "tilt_db": 2.0, "low_db": 1.0, "high_db": -0.5})
    assert meq.hpf_hz == pytest.approx(35.0)
    assert meq.lpf_hz == pytest.approx(20000.0)
    assert meq.bands[0].gain_db == pytest.approx(0.0)   # 1.0 - 0.5*2.0
    assert meq.bands[3].gain_db == pytest.approx(0.5)   # -0.5 + 0.5*2.0

    # Hash continuity for canonical default order vs sensitivity for custom order
    t_def = TrackDspSettings.model_validate({"enabled": True, "eq": {"enabled": True}})
    t_explicit_def = TrackDspSettings.model_validate({
        "enabled": True, "insert_order": ["polish", "eq", "gate", "comp"], "eq": {"enabled": True}
    })
    t_custom = TrackDspSettings.model_validate({
        "enabled": True, "insert_order": ["comp", "eq", "gate", "polish"], "eq": {"enabled": True}
    })
    assert compute_track_dsp_hash({"guitar": t_def}) == compute_track_dsp_hash({"guitar": t_explicit_def})
    assert compute_track_dsp_hash({"guitar": t_def}) != compute_track_dsp_hash({"guitar": t_custom})


def test_polish_tune_hz_normalization_and_hash_parity():
    p_zero = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=0.0))
    p_tiny = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=0.5))
    p_dead = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=500.0))
    assert p_tiny.polish.tune_hz == 0.0
    assert p_dead.polish.tune_hz == 0.0
    assert compute_track_dsp_hash({"drums": p_zero}) == compute_track_dsp_hash({"drums": p_tiny})
    assert compute_track_dsp_hash({"drums": p_zero}) == compute_track_dsp_hash({"drums": p_dead})

    p_low = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=850.0))
    p_1k = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=1000.0))
    assert p_low.polish.tune_hz == 1000.0
    assert compute_track_dsp_hash({"drums": p_low}) == compute_track_dsp_hash({"drums": p_1k})

    p_valid = TrackDspSettings(enabled=True, polish=PolimentoParams(enabled=True, amount=0.5, tune_hz=3200.0))
    assert p_valid.polish.tune_hz == 3200.0


def test_non_destructive_bypass_flags_preserve_values_and_wire_sentinels():
    from maestro_engine.dsp_contract_gen import MASTER_IDX, STRIP_IDX
    from maestro_engine.show_plans import ShowPlan

    # Legacy inference when booleans are omitted
    leg_eq = EqParams.model_validate({"enabled": True, "hpf_hz": 120.0, "lpf_hz": 20000.0, "sat_drive": 0.4})
    assert leg_eq.hpf_enabled is True
    assert leg_eq.lpf_enabled is False
    assert leg_eq.sat_enabled is True

    # Explicit disable preserves values in model dump while emitting wire sentinels
    t_off = TrackDspSettings(
        enabled=True,
        eq=EqParams(
            enabled=True,
            hpf_enabled=False,
            hpf_hz=120.0,
            lpf_enabled=False,
            lpf_hz=8000.0,
            sat_enabled=False,
            sat_drive=0.55,
        ),
    )
    t_on = TrackDspSettings(
        enabled=True,
        eq=EqParams(
            enabled=True,
            hpf_enabled=True,
            hpf_hz=120.0,
            lpf_enabled=True,
            lpf_hz=8000.0,
            sat_enabled=True,
            sat_drive=0.55,
        ),
    )
    assert t_off.eq.hpf_hz == 120.0
    assert t_off.eq.lpf_hz == 8000.0
    assert t_off.eq.sat_drive == 0.55
    assert compute_track_dsp_hash({"guitar": t_off}) != compute_track_dsp_hash({"guitar": t_on})
    arr_off = t_off.to_strip_param_array("guitar")
    assert arr_off[STRIP_IDX["EQ_HPF_HZ"]] == 20.0
    assert arr_off[STRIP_IDX["EQ_LPF_HZ"]] == 20000.0
    assert arr_off[STRIP_IDX["EQ_SAT_DRIVE"]] == 0.0
    arr_on = t_on.to_strip_param_array("guitar")
    assert arr_on[STRIP_IDX["EQ_HPF_HZ"]] == 120.0
    assert arr_on[STRIP_IDX["EQ_LPF_HZ"]] == 8000.0
    assert arr_on[STRIP_IDX["EQ_SAT_DRIVE"]] == 0.55

    # Master Tape Mono Bass and Bus Comp SC HPF bypass
    m = MasterChainSettings(
        enabled=True,
        tape=MasterTapeParams(enabled=True, mono_bass_enabled=False, mono_bass_hz=140.0),
        eq=MasterEqParams(enabled=True, hpf_enabled=False, hpf_hz=60.0, lpf_enabled=False, lpf_hz=14000.0),
        bus_comp=MasterBusCompParams(enabled=True, sc_hpf_enabled=False, sc_hpf_hz=95.0),
    )
    assert m.tape.mono_bass_hz == 140.0
    assert m.bus_comp.sc_hpf_hz == 95.0
    m_arr = m.to_master_param_array()
    assert m_arr[MASTER_IDX["MONO_BASS_HZ"]] == 20.0
    assert m_arr[MASTER_IDX["BUS_COMP_SC_HPF_HZ"]] == 20.0
    assert m_arr[MASTER_IDX["EQ_HPF_HZ"]] == 20.0
    assert m_arr[MASTER_IDX["EQ_LPF_HZ"]] == 20000.0

    # ShowPlan preserves target_lufs_saved while target_lufs is None
    plan = ShowPlan(name="Test Show", target_lufs=None, target_lufs_saved=-16.5)
    assert plan.target_lufs is None
    assert plan.target_lufs_saved == -16.5


def test_eq_filter_slopes_persist_and_serialize_incl_48db():
    from maestro_engine.dsp_contract_gen import MASTER_IDX, STRIP_IDX

    expected = [("6db", "6db", 0), ("12db", "12db", 1), ("lr12", "12db", 1), ("18db", "18db", 3), ("24db", "24db", 4), ("lr24", "24db", 4), ("36db", "36db", 7), ("48db", "48db", 6)]
    for raw_s, canon_s, wire_code in expected:
        t = TrackDspSettings(enabled=True, eq=EqParams(enabled=True, hpf_enabled=True, hpf_hz=120.0, hpf_slope=raw_s, lpf_enabled=True, lpf_hz=8000.0, lpf_slope=raw_s))
        assert t.eq.hpf_slope == canon_s
        assert t.eq.lpf_slope == canon_s
        t_arr = t.to_strip_param_array("guitar")
        assert t_arr[STRIP_IDX["EQ_HPF_SLOPE"]] == float(wire_code)
        assert t_arr[STRIP_IDX["EQ_LPF_SLOPE"]] == float(wire_code)

        m = MasterChainSettings(enabled=True, eq=MasterEqParams(enabled=True, hpf_enabled=True, hpf_hz=80.0, hpf_slope=raw_s, lpf_enabled=True, lpf_hz=12000.0, lpf_slope=raw_s))
        assert m.eq.hpf_slope == canon_s
        assert m.eq.lpf_slope == canon_s
        m_arr = m.to_master_param_array()
        assert m_arr[MASTER_IDX["EQ_HPF_SLOPE"]] == float(wire_code)
        assert m_arr[MASTER_IDX["EQ_LPF_SLOPE"]] == float(wire_code)
