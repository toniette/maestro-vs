#!/usr/bin/env python3
"""
Opt-in empirical benchmark harness for MaestroVS stem separation & quantization.
Measures wall-clock time, peak RSS, harmonic-bed reconstruction SNR, alignment lag,
linked gain, and quantization mode (bypass_identity vs rubberband_r3).

Example:
  PYTHONPATH=engine engine/.venv/bin/python engine/scripts/benchmark_stems.py \
    --project-id vs_de1929b838 --engine bs_roformer_cascade
"""
from __future__ import annotations

import argparse
import resource
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from maestro_engine.audio_io import compute_linked_gain, load_audio_stereo, save_audio_wav
from maestro_engine.models import SeparationEngine
from maestro_engine.pipeline import _find_source_file, load_project_map, get_project_dir
from maestro_engine.separator import separate_stems_with_result
from maestro_engine.stems_catalog import CANONICAL_STEMS
from maestro_engine.tempo_quantizer import analyze_tempo_regions, quantize_stems


def main() -> int:
    parser = argparse.ArgumentParser(description="MaestroVS stem separation benchmark")
    parser.add_argument("--project-id", required=True)
    parser.add_argument(
        "--engine",
        default="bs_roformer_cascade",
        choices=[e.value for e in SeparationEngine],
    )
    args = parser.parse_args()

    proj = load_project_map(args.project_id)
    pdir = get_project_dir(args.project_id)
    src = _find_source_file(pdir, proj)
    full_audio, sr = load_audio_stereo(src, sr=proj.sample_rate)

    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="maestro_bench_") as td:
        canon = Path(td) / "canonical.wav"
        save_audio_wav(canon, full_audio, sr=sr, bit_depth=32, peak_limit=False)
        res = separate_stems_with_result(
            canonical_wav_path=canon,
            target_samples=int(full_audio.shape[1]),
            sr=sr,
            engine=SeparationEngine(args.engine),
            progress_cb=lambda p, s, d: print(f"[{p*100:5.1f}%] ({s}) {d}", flush=True),
        )

    t_sep = time.monotonic() - t0
    tempo_res = analyze_tempo_regions(
        stems=res.stems,
        full_audio=full_audio,
        sr=sr,
        count_in_bars=proj.config.click.count_in_bars,
        tempo_change_sensitivity=proj.config.tempo_change_sensitivity,
    )
    t_q0 = time.monotonic()
    q_stems, q_rep = quantize_stems(res.stems, tempo_res, sr=sr, return_report=True)
    t_q = time.monotonic() - t_q0
    gain, gain_db = compute_linked_gain(q_stems, stem_keys=CANONICAL_STEMS)
    rss_gib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024.0 * 1024.0)

    print("\n=== BENCHMARK REPORT ===")
    print(f"project_id           : {args.project_id}")
    print(f"engine               : {res.engine_used} ({res.device})")
    print(f"models_used          : {res.models_used}")
    print(f"residual_policy      : {res.residual_policy}")
    print(f"harmonic_bed_snr_db  : {res.harmonic_bed_snr_db}")
    print(f"alignment_lag_samples: {res.alignment_lag_samples}")
    print(f"quantization_mode    : {q_rep.mode} (max_drift={q_rep.max_drift_ms:.3f} ms)")
    print(f"linked_gain          : {gain:.4f} ({gain_db:.2f} dB)")
    print(f"separate_sec         : {t_sep:.2f}s")
    print(f"quantize_sec         : {t_q:.2f}s")
    print(f"parent_peak_rss      : {rss_gib:.2f} GiB (worker subprocess releases RAM on exit)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
