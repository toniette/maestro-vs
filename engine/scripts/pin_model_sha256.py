#!/usr/bin/env python3
"""Compute or verify pinned SHA-256 digests for the 9 BS_ROFORMER_CASCADE model artifacts."""

from __future__ import annotations

import argparse
import importlib.metadata
import sys
from pathlib import Path

from maestro_engine.separation.spec import (
    CASCADE_REQUIRED_ARTIFACTS,
    MODEL_SHA256,
    PINNED_AUDIO_SEPARATOR_VERSION,
    compute_file_sha256,
)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Compute or verify SHA-256 digests for the 9 BS_ROFORMER_CASCADE artifacts."
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=Path.home() / ".maestro_vs" / "models",
        help="Directory containing downloaded separation model artifacts.",
    )
    parser.add_argument(
        "--verify",
        action="store_true",
        help="Verify files in --models-dir against maestro_engine.separation.spec.MODEL_SHA256.",
    )
    args = parser.parse_args()

    try:
        installed_ver = importlib.metadata.version("audio-separator")
    except importlib.metadata.PackageNotFoundError:
        installed_ver = "not-installed"

    models_dir: Path = args.models_dir.expanduser()
    if not models_dir.is_dir():
        print(f"ERROR: models directory does not exist: {models_dir}", file=sys.stderr)
        return 1

    if args.verify:
        if len(MODEL_SHA256) != len(CASCADE_REQUIRED_ARTIFACTS):
            print(
                f"ERROR: MODEL_SHA256 has {len(MODEL_SHA256)} entries, expected {len(CASCADE_REQUIRED_ARTIFACTS)}.",
                file=sys.stderr,
            )
            return 1
        failed = False
        for fname in CASCADE_REQUIRED_ARTIFACTS:
            path = models_dir / fname
            expected = MODEL_SHA256.get(fname)
            if not expected:
                print(f"MISSING_PIN: {fname}", file=sys.stderr)
                failed = True
                continue
            if not path.is_file():
                print(f"MISSING_FILE: {path}", file=sys.stderr)
                failed = True
                continue
            actual = compute_file_sha256(path)
            if actual != expected.lower():
                print(
                    f"MISMATCH: {fname} expected={expected.lower()} actual={actual}",
                    file=sys.stderr,
                )
                failed = True
            else:
                print(f"OK: {fname} {actual}")
        if failed:
            return 1
        print(
            f"All {len(CASCADE_REQUIRED_ARTIFACTS)} artifacts verified "
            f"(pinned audio-separator={PINNED_AUDIO_SEPARATOR_VERSION}, installed={installed_ver})."
        )
        return 0

    print(f"# audio-separator installed: {installed_ver}")
    print("MODEL_SHA256: Dict[str, str] = {")
    missing = False
    for fname in CASCADE_REQUIRED_ARTIFACTS:
        path = models_dir / fname
        if not path.is_file():
            print(f"ERROR: missing artifact {path}", file=sys.stderr)
            missing = True
            continue
        digest = compute_file_sha256(path)
        print(f'    "{fname}": "{digest}",')
    print("}")
    return 1 if missing else 0


if __name__ == "__main__":
    raise SystemExit(main())
