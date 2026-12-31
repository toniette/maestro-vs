from __future__ import annotations

import ctypes
import platform
from pathlib import Path
from typing import Optional, Tuple

import numpy as np
from scipy.signal import fftconvolve

from .dsp_contract_gen import (
    DSP_ABI_VERSION,
    MASTER_METER_COUNT,
    MASTER_PARAM_COUNT,
    STRIP_METER_COUNT,
    STRIP_PARAM_COUNT,
)
from .dsp_models import MasterChainSettings, TrackDspSettings


def _resolve_native_lib_path() -> Path:
    sys_name = platform.system().lower()
    mach = platform.machine().lower()
    if mach in ("amd64", "x86_64"):
        arch = "x86_64"
    elif mach in ("arm64", "aarch64"):
        arch = "arm64"
    else:
        arch = mach
    if sys_name.startswith("linux"):
        plat_dir, lib_name = f"linux-{arch}", "libdsp_core.so"
    elif sys_name.startswith("darwin"):
        plat_dir, lib_name = f"darwin-{arch}", "libdsp_core.dylib"
    elif sys_name.startswith("windows"):
        plat_dir, lib_name = f"win32-{arch}", "dsp_core.dll"
    else:
        raise RuntimeError(f"Plataforma não suportada para dsp_core nativo: {sys_name}")
    return Path(__file__).resolve().parent / "_native" / plat_dir / lib_name


_LIB: Optional[ctypes.CDLL] = None


def load_dsp_lib() -> ctypes.CDLL:
    global _LIB
    if _LIB is not None:
        return _LIB

    lib_path = _resolve_native_lib_path()
    if not lib_path.exists():
        raise FileNotFoundError(
            f"Biblioteca nativa dsp_core não encontrada em {lib_path}. Execute: python3 scripts/build_dsp.py"
        )
    lib = ctypes.CDLL(str(lib_path))

    lib.maestro_dsp_abi_version.argtypes = []
    lib.maestro_dsp_abi_version.restype = ctypes.c_uint32

    abi = int(lib.maestro_dsp_abi_version())
    if abi != DSP_ABI_VERSION:
        raise RuntimeError(f"ABI incompatível em dsp_core: biblioteca={abi}, esperado={DSP_ABI_VERSION}")

    lib.maestro_room_ir_frame_count.argtypes = [ctypes.c_uint32]
    lib.maestro_room_ir_frame_count.restype = ctypes.c_size_t
    lib.maestro_room_ir_generate.argtypes = [
        ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.c_size_t,
    ]
    lib.maestro_room_ir_generate.restype = ctypes.c_size_t

    lib.maestro_strip_new.argtypes = [ctypes.c_uint32]
    lib.maestro_strip_new.restype = ctypes.c_void_p
    lib.maestro_strip_free.argtypes = [ctypes.c_void_p]
    lib.maestro_strip_free.restype = None
    lib.maestro_strip_reset.argtypes = [ctypes.c_void_p]
    lib.maestro_strip_reset.restype = None
    lib.maestro_strip_set_params.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_double), ctypes.c_size_t]
    lib.maestro_strip_set_params.restype = ctypes.c_int32
    lib.maestro_strip_process.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.c_size_t,
    ]
    lib.maestro_strip_process.restype = ctypes.c_int32
    lib.maestro_strip_get_meters.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_size_t]
    lib.maestro_strip_get_meters.restype = ctypes.c_int32

    lib.maestro_master_new.argtypes = [ctypes.c_uint32]
    lib.maestro_master_new.restype = ctypes.c_void_p
    lib.maestro_master_free.argtypes = [ctypes.c_void_p]
    lib.maestro_master_free.restype = None
    lib.maestro_master_reset.argtypes = [ctypes.c_void_p]
    lib.maestro_master_reset.restype = None
    lib.maestro_master_latency_samples.argtypes = [ctypes.c_void_p]
    lib.maestro_master_latency_samples.restype = ctypes.c_uint32
    lib.maestro_master_set_params.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_double), ctypes.c_size_t]
    lib.maestro_master_set_params.restype = ctypes.c_int32
    lib.maestro_master_process.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.c_size_t,
    ]
    lib.maestro_master_process.restype = ctypes.c_int32
    lib.maestro_master_get_meters.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_size_t]
    lib.maestro_master_get_meters.restype = ctypes.c_int32

    _LIB = lib
    return lib


def is_native_dsp_available() -> bool:
    try:
        load_dsp_lib()
        return True
    except Exception:
        return False


def generate_room_ir(sample_rate: int) -> np.ndarray:
    """Generate deterministic stereo room IR of shape (2, N) float32 matching Web Audio ConvolverNode."""
    lib = load_dsp_lib()
    n = int(lib.maestro_room_ir_frame_count(int(sample_rate)))
    out_l = np.zeros(n, dtype=np.float32)
    out_r = np.zeros(n, dtype=np.float32)
    got = int(
        lib.maestro_room_ir_generate(
            int(sample_rate),
            out_l.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            out_r.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            n,
        )
    )
    return np.stack([out_l[:got], out_r[:got]], axis=0)


def convolve_stereo_room_ir(audio: np.ndarray, ir: np.ndarray, target_len: Optional[int] = None) -> np.ndarray:
    """Offline stereo room convolution matching Web Audio ConvolverNode (normalize=False)."""
    if audio.shape[1] == 0 or ir.shape[1] == 0:
        return np.zeros_like(audio, dtype=np.float32)
    n_out = target_len if target_len is not None else audio.shape[1]
    wl = fftconvolve(audio[0].astype(np.float64), ir[0].astype(np.float64), mode="full")[:n_out]
    wr = fftconvolve(audio[1].astype(np.float64), ir[1].astype(np.float64), mode="full")[:n_out]
    if wl.shape[0] < n_out:
        wl = np.pad(wl, (0, n_out - wl.shape[0]))
        wr = np.pad(wr, (0, n_out - wr.shape[0]))
    return np.stack([wl.astype(np.float32), wr.astype(np.float32)], axis=0)


class NativeChannelStrip:
    def __init__(self, sample_rate: int):
        self._lib = load_dsp_lib()
        self._ptr = self._lib.maestro_strip_new(int(sample_rate))
        if not self._ptr:
            raise RuntimeError("Falha ao alocar ChannelStripCore.")

    def close(self) -> None:
        if getattr(self, "_ptr", None):
            self._lib.maestro_strip_free(self._ptr)
            self._ptr = None

    def __enter__(self) -> "NativeChannelStrip":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def reset(self) -> None:
        self._lib.maestro_strip_reset(self._ptr)

    def set_params_array(self, params: np.ndarray | list[float]) -> None:
        arr = np.ascontiguousarray(params, dtype=np.float64)
        if arr.size != STRIP_PARAM_COUNT:
            raise ValueError(f"Esperados {STRIP_PARAM_COUNT} parâmetros; recebidos {arr.size}.")
        rc = self._lib.maestro_strip_set_params(
            self._ptr,
            arr.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
            arr.size,
        )
        if rc != 0:
            raise RuntimeError(f"maestro_strip_set_params retornou erro {rc}.")

    def set_settings(self, settings: TrackDspSettings, stem_type: str) -> None:
        self.set_params_array(settings.to_strip_param_array(stem_type))

    def get_meters(self) -> np.ndarray:
        out = np.zeros(STRIP_METER_COUNT, dtype=np.float32)
        self._lib.maestro_strip_get_meters(
            self._ptr,
            out.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            STRIP_METER_COUNT,
        )
        return out

    def process_block(self, in_l: np.ndarray, in_r: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        l = np.ascontiguousarray(in_l, dtype=np.float32)
        r = np.ascontiguousarray(in_r, dtype=np.float32)
        frames = int(min(l.size, r.size))
        ol = np.zeros(frames, dtype=np.float32)
        or_ = np.zeros(frames, dtype=np.float32)
        rc = self._lib.maestro_strip_process(
            self._ptr,
            l.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            r.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            ol.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            or_.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            frames,
        )
        if rc != 0:
            raise RuntimeError(f"maestro_strip_process retornou erro {rc}.")
        return ol, or_

    def process_stereo(self, audio: np.ndarray, block_size: int = 4096) -> Tuple[np.ndarray, float]:
        """Process full (2, N) stereo array in streaming blocks. Returns (out_stereo, reverb_send_linear)."""
        n = int(audio.shape[1])
        out = np.zeros((2, n), dtype=np.float32)
        src_l = np.ascontiguousarray(audio[0], dtype=np.float32)
        src_r = np.ascontiguousarray(audio[1], dtype=np.float32)
        for pos in range(0, n, block_size):
            end = min(n, pos + block_size)
            ol, or_ = self.process_block(src_l[pos:end], src_r[pos:end])
            out[0, pos:end] = ol
            out[1, pos:end] = or_
        meters = self.get_meters()
        return out, float(meters[3])


class NativeMasterBus:
    def __init__(self, sample_rate: int):
        self._lib = load_dsp_lib()
        self._ptr = self._lib.maestro_master_new(int(sample_rate))
        if not self._ptr:
            raise RuntimeError("Falha ao alocar MasterBusCore.")

    def close(self) -> None:
        if getattr(self, "_ptr", None):
            self._lib.maestro_master_free(self._ptr)
            self._ptr = None

    def __enter__(self) -> "NativeMasterBus":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    @property
    def latency_samples(self) -> int:
        return int(self._lib.maestro_master_latency_samples(self._ptr))

    def reset(self) -> None:
        self._lib.maestro_master_reset(self._ptr)

    def set_params_array(self, params: np.ndarray | list[float]) -> None:
        arr = np.ascontiguousarray(params, dtype=np.float64)
        if arr.size != MASTER_PARAM_COUNT:
            raise ValueError(f"Esperados {MASTER_PARAM_COUNT} parâmetros; recebidos {arr.size}.")
        rc = self._lib.maestro_master_set_params(
            self._ptr,
            arr.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
            arr.size,
        )
        if rc != 0:
            raise RuntimeError(f"maestro_master_set_params retornou erro {rc}.")

    def set_settings(self, settings: MasterChainSettings) -> None:
        self.set_params_array(settings.to_master_param_array())

    def get_meters(self) -> np.ndarray:
        out = np.zeros(MASTER_METER_COUNT, dtype=np.float32)
        self._lib.maestro_master_get_meters(
            self._ptr,
            out.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            MASTER_METER_COUNT,
        )
        return out

    def process_block(self, in_l: np.ndarray, in_r: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        l = np.ascontiguousarray(in_l, dtype=np.float32)
        r = np.ascontiguousarray(in_r, dtype=np.float32)
        frames = int(min(l.size, r.size))
        ol = np.zeros(frames, dtype=np.float32)
        or_ = np.zeros(frames, dtype=np.float32)
        rc = self._lib.maestro_master_process(
            self._ptr,
            l.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            r.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            ol.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            or_.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            frames,
        )
        if rc != 0:
            raise RuntimeError(f"maestro_master_process retornou erro {rc}.")
        return ol, or_

    def process_stereo_compensated(self, audio: np.ndarray, block_size: int = 4096) -> np.ndarray:
        """
        Process full (2, N) stereo array through MasterBusCore in streaming blocks,
        feeding L_master zero samples after EOF and discarding the first L_master outputs
        for exact 0-sample group-delay alignment.
        """
        n = int(audio.shape[1])
        lat = self.latency_samples
        total_in = n + lat
        padded = np.zeros((2, total_in), dtype=np.float32)
        padded[:, :n] = audio
        out_full = np.zeros((2, total_in), dtype=np.float32)
        for pos in range(0, total_in, block_size):
            end = min(total_in, pos + block_size)
            ol, or_ = self.process_block(padded[0, pos:end], padded[1, pos:end])
            out_full[0, pos:end] = ol
            out_full[1, pos:end] = or_
        return out_full[:, lat : lat + n].copy()
