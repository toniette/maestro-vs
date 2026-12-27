from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any


def _emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


class _JsonLogHandler(logging.Handler):
    """Forward audio-separator download/inference log lines as structured JSON progress."""

    def emit(self, record: logging.LogRecord) -> None:
        msg = record.getMessage()
        low = msg.lower()
        if "download" in low or "fetching" in low:
            _emit({"event": "stage", "sub_stage": "downloading_model", "detail": msg[:220]})
        elif "separating" in low or "processing" in low or "chunk" in low:
            _emit({"event": "stage", "sub_stage": "separating", "detail": msg[:220]})


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated MaestroVS audio-separator worker subprocess")
    parser.add_argument("--input", required=True, help="Canonical input WAV path")
    parser.add_argument("--output-dir", required=True, help="Directory where separated WAV stems are written")
    parser.add_argument("--model", required=True, help="audio-separator model checkpoint filename")
    parser.add_argument("--models-dir", required=True, help="Persistent model cache directory")
    parser.add_argument("--threads", type=int, default=min(8, os.cpu_count() or 4))
    parser.add_argument("--sample-rate", type=int, default=44100)
    args = parser.parse_args()

    threads = max(1, int(args.threads))
    os.environ["OMP_NUM_THREADS"] = str(threads)
    os.environ["MKL_NUM_THREADS"] = str(threads)
    os.environ["OPENBLAS_NUM_THREADS"] = str(threads)
    os.environ["NUMEXPR_NUM_THREADS"] = str(threads)

    models_dir = Path(args.models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    try:
        import torch

        torch.set_num_threads(threads)
        device = "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        device = "cpu"

    try:
        from audio_separator.separator import Separator
        from audio_separator.separator.uvr_lib_v5 import spec_utils

        # Bypass independent per-stem normalization so relative gains and residual math stay exact
        spec_utils.normalize = lambda wave, max_peak=1.0, min_peak=0.0: wave
    except Exception as exc:
        _emit({"event": "error", "code": "backend_unavailable", "message": f"audio-separator indisponível: {exc}"})
        return 2

    handler = _JsonLogHandler()
    sep_logger = logging.getLogger("audio_separator")
    sep_logger.setLevel(logging.INFO)
    sep_logger.addHandler(handler)

    try:
        model_cached = (models_dir / args.model).exists()
        _emit({
            "event": "stage",
            "sub_stage": "loading_model" if model_cached else "downloading_model",
            "device": device,
            "detail": (
                f"Carregando {args.model} ({device.upper()})..."
                if model_cached
                else f"Baixando checkpoint único {args.model} para {models_dir}..."
            ),
        })

        sep = Separator(
            log_level=logging.INFO,
            model_file_dir=str(models_dir),
            output_dir=str(out_dir),
            output_format="WAV",
            normalization_threshold=1.0,
            amplification_threshold=0.0,
            sample_rate=args.sample_rate,
            use_soundfile=True,
        )
        sep.load_model(model_filename=args.model)

        _emit({
            "event": "stage",
            "sub_stage": "separating",
            "device": device,
            "detail": f"Separando áudio com {args.model} ({device.upper()})...",
        })
        output_files = sep.separate(args.input)
        resolved = [
            str((out_dir / f) if not Path(f).is_absolute() else Path(f))
            for f in (output_files or [])
        ]
        _emit({"event": "done", "device": device, "files": resolved})
        return 0
    except MemoryError as exc:
        _emit({"event": "error", "code": "oom", "message": f"Memória RAM insuficiente no worker: {exc}"})
        return 137
    except Exception as exc:
        msg = str(exc)
        code = "download_error" if ("download" in msg.lower() or "connection" in msg.lower() or "http" in msg.lower()) else "runtime_error"
        _emit({"event": "error", "code": code, "message": msg})
        return 1


if __name__ == "__main__":
    sys.exit(main())
