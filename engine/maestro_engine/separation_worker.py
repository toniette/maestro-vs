from __future__ import annotations

import argparse
import ctypes
import json
import logging
import os
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any


def _apply_low_priority_and_parent_watchdog() -> None:
    """Lower OS scheduling priority on this worker subprocess and self-terminate if parent dies."""
    if os.name == "posix":
        try:
            os.nice(15)
        except Exception:
            pass

        # Linux PR_SET_PDEATHSIG(SIGTERM) ensures no orphaned 100%-CPU worker if FastAPI exits unexpectedly
        if sys.platform.startswith("linux"):
            try:
                libc = ctypes.CDLL("libc.so.6")
                PR_SET_PDEATHSIG = 1
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
            except Exception:
                pass

    initial_ppid = os.getppid()

    def _watch_parent() -> None:
        while True:
            time.sleep(2.0)
            if os.getppid() != initial_ppid:
                try:
                    os.kill(os.getpid(), signal.SIGTERM)
                except Exception:
                    os._exit(1)
                return

    threading.Thread(target=_watch_parent, name="parent-watchdog", daemon=True).start()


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


def _is_oom_error(exc: BaseException) -> bool:
    if isinstance(exc, MemoryError):
        return True
    if type(exc).__name__ == "OutOfMemoryError":
        return True
    msg = str(exc).lower()
    return "out of memory" in msg or "cuda error: out of memory" in msg


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated MaestroVS audio-separator worker subprocess")
    parser.add_argument("--input", required=False, default="", help="Canonical input WAV path")
    parser.add_argument("--output-dir", required=False, default="", help="Directory where separated WAV stems are written")
    parser.add_argument("--model", required=True, help="audio-separator model checkpoint filename")
    parser.add_argument("--models-dir", required=True, help="Persistent model cache directory")
    parser.add_argument("--threads", type=int, default=min(8, os.cpu_count() or 4))
    parser.add_argument("--sample-rate", type=int, default=44100)
    parser.add_argument("--prefetch-only", action="store_true", help="Download/verify model files and exit without separating")
    args = parser.parse_args()

    if not args.prefetch_only and (not args.input or not args.output_dir):
        parser.error("--input and --output-dir are required unless --prefetch-only is set")

    threads = max(1, int(args.threads))
    os.environ["OMP_NUM_THREADS"] = str(threads)
    os.environ["MKL_NUM_THREADS"] = str(threads)
    os.environ["OPENBLAS_NUM_THREADS"] = str(threads)
    os.environ["NUMEXPR_NUM_THREADS"] = str(threads)
    os.environ["OMP_WAIT_POLICY"] = "PASSIVE"
    os.environ["KMP_BLOCKTIME"] = "0"
    _apply_low_priority_and_parent_watchdog()

    models_dir = Path(args.models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)
    out_dir = Path(args.output_dir) if args.output_dir else models_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    try:
        import torch

        torch.set_num_threads(threads)
        try:
            torch.set_num_interop_threads(1)
        except Exception:
            pass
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
        from maestro_engine.separation import is_model_cached

        model_cached = is_model_cached(args.model, models_dir)
        _emit({
            "event": "stage",
            "sub_stage": "loading_model" if model_cached else "downloading_model",
            "device": device,
            "detail": (
                f"Carregando {args.model} ({device.upper()})..."
                if model_cached
                else f"Baixando recursos para {args.model} em {models_dir}..."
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

        if args.prefetch_only:
            if not is_model_cached(args.model, models_dir):
                _emit({
                    "event": "error",
                    "code": "download_error",
                    "message": f"Arquivos obrigatórios de {args.model} ausentes ou incompletos após download.",
                })
                return 1
            _emit({"event": "done", "device": device, "files": []})
            return 0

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
    except Exception as exc:
        if _is_oom_error(exc):
            _emit({
                "event": "error",
                "code": "oom",
                "message": f"Memória insuficiente durante separação neural: {exc}",
            })
            return 137
        msg = str(exc)
        code = "download_error" if ("download" in msg.lower() or "connection" in msg.lower() or "http" in msg.lower()) else "runtime_error"
        _emit({"event": "error", "code": code, "message": msg})
        return 1


if __name__ == "__main__":
    sys.exit(main())
