#!/usr/bin/env python3
"""Build Rust dsp_core into WASM (AudioWorklet) and host native shared library (ctypes)."""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "dsp_core" / "Cargo.toml"
WASM_DST = ROOT / "frontend" / "public" / "wasm" / "dsp_core.wasm"


def _native_target_info() -> tuple[str, str]:
    sys_name = platform.system().lower()
    mach = platform.machine().lower()
    if mach in ("amd64", "x86_64"):
        arch = "x86_64"
    elif mach in ("arm64", "aarch64"):
        arch = "arm64"
    else:
        arch = mach
    if sys_name.startswith("linux"):
        return f"linux-{arch}", "libdsp_core.so"
    if sys_name.startswith("darwin"):
        return f"darwin-{arch}", "libdsp_core.dylib"
    if sys_name.startswith("windows"):
        return f"win32-{arch}", "dsp_core.dll"
    raise RuntimeError(f"Unsupported OS: {sys_name}")


def main() -> int:
    env = dict(os.environ)
    cargo_bin = str(Path.home() / ".cargo" / "bin")
    env["PATH"] = f"{cargo_bin}:{env.get('PATH', '')}"

    # 1) Generate & verify DSP contract
    subprocess.run([sys.executable, str(ROOT / "scripts" / "generate_dsp_contract.py")], check=True, env=env)

    # 2) Build WASM target
    subprocess.run(
        ["cargo", "build", "--manifest-path", str(MANIFEST), "--release", "--target", "wasm32-unknown-unknown"],
        check=True,
        env=env,
    )
    wasm_src = ROOT / "dsp_core" / "target" / "wasm32-unknown-unknown" / "release" / "dsp_core.wasm"
    WASM_DST.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(wasm_src, WASM_DST)
    print(f"Staged WASM -> {WASM_DST} ({WASM_DST.stat().st_size} bytes)")

    # 3) Build host native cdylib
    subprocess.run(
        ["cargo", "build", "--manifest-path", str(MANIFEST), "--release"],
        check=True,
        env=env,
    )
    plat_dir, lib_name = _native_target_info()
    native_src = ROOT / "dsp_core" / "target" / "release" / lib_name
    native_dst = ROOT / "engine" / "maestro_engine" / "_native" / plat_dir / lib_name
    native_dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(native_src, native_dst)
    print(f"Staged native lib -> {native_dst} ({native_dst.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
