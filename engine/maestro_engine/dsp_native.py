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
    a_l = np.ascontiguousarray(audio[0], dtype=np.float32)
    a_r = np.ascontiguousarray(audio[1], dtype=np.float32)
    ir_l = np.ascontiguousarray(ir[0], dtype=np.float32)
    ir_r = np.ascontiguousarray(ir[1], dtype=np.float32)
    wl = fftconvolve(a_l, ir_l, mode="full")[:n_out]
    wr = fftconvolve(a_r, ir_r, mode="full")[:n_out]
    out = np.zeros((2, n_out), dtype=np.float32)
    out[0, : wl.shape[0]] = wl.astype(np.float32, copy=False)
    out[1, : wr.shape[0]] = wr.astype(np.float32, copy=False)
    return out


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
        blk = max(1, int(block_size))
        ol_buf = np.empty(min(blk, max(1, n)), dtype=np.float32)
        or_buf = np.empty(min(blk, max(1, n)), dtype=np.float32)
        for pos in range(0, n, blk):
            end = min(n, pos + blk)
            frames = end - pos
            rc = self._lib.maestro_strip_process(
                self._ptr,
                src_l[pos:end].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                src_r[pos:end].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                ol_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                or_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                frames,
            )
            if rc != 0:
                raise RuntimeError(f"maestro_strip_process retornou erro {rc}.")
            out[0, pos:end] = ol_buf[:frames]
            out[1, pos:end] = or_buf[:frames]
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
        out = np.zeros((2, n), dtype=np.float32)
        src_l = np.ascontiguousarray(audio[0], dtype=np.float32)
        src_r = np.ascontiguousarray(audio[1], dtype=np.float32)
        blk = max(1, int(block_size))
        in_l_buf = np.zeros(blk, dtype=np.float32)
        in_r_buf = np.zeros(blk, dtype=np.float32)
        ol_buf = np.empty(blk, dtype=np.float32)
        or_buf = np.empty(blk, dtype=np.float32)
        for pos in range(0, total_in, blk):
            end = min(total_in, pos + blk)
            frames = end - pos
            if pos >= n:
                in_l_buf[:frames] = 0.0
                in_r_buf[:frames] = 0.0
                p_l = in_l_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
                p_r = in_r_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            elif end <= n:
                p_l = src_l[pos:end].ctypes.data_as(ctypes.POINTER(ctypes.c_float))
                p_r = src_r[pos:end].ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            else:
                valid = n - pos
                in_l_buf[:valid] = src_l[pos:n]
                in_l_buf[valid:frames] = 0.0
                in_r_buf[:valid] = src_r[pos:n]
                in_r_buf[valid:frames] = 0.0
                p_l = in_l_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
                p_r = in_r_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            rc = self._lib.maestro_master_process(
                self._ptr,
                p_l,
                p_r,
                ol_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                or_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
                frames,
            )
            if rc != 0:
                raise RuntimeError(f"maestro_master_process retornou erro {rc}.")
            if end > lat:
                blk_start = max(0, lat - pos)
                dst_start = max(0, pos - lat)
                copy_len = frames - blk_start
                if dst_start + copy_len > n:
                    copy_len = n - dst_start
                if copy_len > 0:
                    out[0, dst_start : dst_start + copy_len] = ol_buf[blk_start : blk_start + copy_len]
                    out[1, dst_start : dst_start + copy_len] = or_buf[blk_start : blk_start + copy_len]
        return out
