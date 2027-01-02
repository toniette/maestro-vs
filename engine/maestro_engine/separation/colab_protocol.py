"""Pure protocol schemas and 24-bit FLAC ZIP_STORED codec (zero network imports)."""

from __future__ import annotations

import io
import json
import zipfile
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf

from ..archive_utils import validate_zip_member_safety
from ..stems_catalog import CANONICAL_STEMS
from .racing_backend import RemoteHeartbeatSnapshot
from .spec import PIPELINE_FINGERPRINT, PROTOCOL_VERSION, compute_file_sha256

DRIVE_ROOT_FOLDER_NAME = "MaestroVS (Nuvem)"
DRIVE_QUEUE_FOLDER_NAME = "queue"
DRIVE_CACHE_FOLDER_NAME = "cache"
DRIVE_MODELS_FOLDER_NAME = "models"
DRIVE_SLOT_0_FOLDER_NAME = "slot_0"
DRIVE_META_FILENAME = "meta.json"
DRIVE_HEARTBEAT_FILENAME = "worker_heartbeat.json"
DRIVE_JOB_FILENAME = "job.json"
DRIVE_STATUS_FILENAME = "status.json"

META_SCHEMA_VERSION = 1
HEARTBEAT_TTL_SEC = 90.0
JOB_LEASE_TTL_SEC = 20 * 60.0
FLAC_HEADROOM_CEILING = 0.9999
FLAC_COMPRESSION_LEVEL = 0.125
MAX_PROTOCOL_ZIP_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB safety cap


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_utc_iso(raw: Optional[str]) -> Optional[datetime]:
    if not raw or not isinstance(raw, str):
        return None
    try:
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


@dataclass
class SlotEntry:
    slot_id: str
    job_file_id: str
    status_file_id: str

    def to_dict(self) -> Dict[str, str]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "SlotEntry":
        return cls(
            slot_id=str(raw.get("slot_id") or "slot_0"),
            job_file_id=str(raw.get("job_file_id") or ""),
            status_file_id=str(raw.get("status_file_id") or ""),
        )


@dataclass
class DriveRootMeta:
    schema_version: int = META_SCHEMA_VERSION
    protocol_version: int = PROTOCOL_VERSION
    root_folder_id: str = ""
    heartbeat_file_id: str = ""
    queue_folder_id: str = ""
    cache_folder_id: str = ""
    slots: List[SlotEntry] = field(default_factory=list)
    cache_file_ids: Dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "protocol_version": self.protocol_version,
            "root_folder_id": self.root_folder_id,
            "heartbeat_file_id": self.heartbeat_file_id,
            "queue_folder_id": self.queue_folder_id,
            "cache_folder_id": self.cache_folder_id,
            "slots": [s.to_dict() for s in self.slots],
            "cache_file_ids": dict(self.cache_file_ids),
        }

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "DriveRootMeta":
        slots_raw = raw.get("slots") or []
        return cls(
            schema_version=int(raw.get("schema_version") or META_SCHEMA_VERSION),
            protocol_version=int(raw.get("protocol_version") or PROTOCOL_VERSION),
            root_folder_id=str(raw.get("root_folder_id") or ""),
            heartbeat_file_id=str(raw.get("heartbeat_file_id") or ""),
            queue_folder_id=str(raw.get("queue_folder_id") or ""),
            cache_folder_id=str(raw.get("cache_folder_id") or ""),
            slots=[SlotEntry.from_dict(s) for s in slots_raw if isinstance(s, dict)],
            cache_file_ids={str(k): str(v) for k, v in (raw.get("cache_file_ids") or {}).items()},
        )


@dataclass
class WorkerHeartbeat:
    worker_id: str = ""
    protocol_version: int = PROTOCOL_VERSION
    worker_version: str = ""
    pipeline_fingerprint: str = ""
    gpu_name: str = ""
    vram_gb: float = 0.0
    gpu_available: bool = False
    cached_models: List[str] = field(default_factory=list)
    state: str = "warming_up"  # "warming_up" | "idle" | "busy"
    active_job_id: Optional[str] = None
    updated_at_utc: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "WorkerHeartbeat":
        return cls(
            worker_id=str(raw.get("worker_id") or ""),
            protocol_version=int(raw.get("protocol_version") or 0),
            worker_version=str(raw.get("worker_version") or ""),
            pipeline_fingerprint=str(raw.get("pipeline_fingerprint") or ""),
            gpu_name=str(raw.get("gpu_name") or ""),
            vram_gb=float(raw.get("vram_gb") or 0.0),
            gpu_available=bool(raw.get("gpu_available", False)),
            cached_models=[str(m) for m in (raw.get("cached_models") or [])],
            state=str(raw.get("state") or "warming_up"),
            active_job_id=raw.get("active_job_id"),
            updated_at_utc=str(raw.get("updated_at_utc") or ""),
        )

    def age_sec(self, now_utc: Optional[datetime] = None) -> float:
        ts = parse_utc_iso(self.updated_at_utc)
        if ts is None:
            return float("inf")
        now = now_utc or datetime.now(timezone.utc)
        return max(0.0, (now - ts).total_seconds())

    def to_snapshot(self, now_utc: Optional[datetime] = None) -> RemoteHeartbeatSnapshot:
        return RemoteHeartbeatSnapshot(
            worker_id=self.worker_id,
            protocol_version=self.protocol_version,
            worker_version=self.worker_version,
            pipeline_fingerprint=self.pipeline_fingerprint,
            gpu_name=self.gpu_name,
            gpu_available=self.gpu_available,
            state=self.state,
            age_sec=self.age_sec(now_utc),
            active_job_id=self.active_job_id,
        )


@dataclass
class SlotJobManifest:
    state: str = "idle"  # "idle" | "pending" | "draining"
    protocol_version: int = PROTOCOL_VERSION
    pipeline_fingerprint: str = PIPELINE_FINGERPRINT
    client_instance_id: str = ""
    job_id: str = ""
    attempt: int = 1
    job_nonce: str = ""
    engine: str = ""
    sample_rate: int = 44100
    target_samples: int = 0
    input_file_id: str = ""
    input_size: int = 0
    input_sha256: str = ""
    stems_file_id: str = ""
    lease_expires_at_utc: str = ""
    cancel_requested: bool = False
    retry_hint: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "SlotJobManifest":
        return cls(
            state=str(raw.get("state") or "idle"),
            protocol_version=int(raw.get("protocol_version") or PROTOCOL_VERSION),
            pipeline_fingerprint=str(raw.get("pipeline_fingerprint") or ""),
            client_instance_id=str(raw.get("client_instance_id") or ""),
            job_id=str(raw.get("job_id") or ""),
            attempt=int(raw.get("attempt") or 1),
            job_nonce=str(raw.get("job_nonce") or ""),
            engine=str(raw.get("engine") or ""),
            sample_rate=int(raw.get("sample_rate") or 44100),
            target_samples=int(raw.get("target_samples") or 0),
            input_file_id=str(raw.get("input_file_id") or ""),
            input_size=int(raw.get("input_size") or 0),
            input_sha256=str(raw.get("input_sha256") or ""),
            stems_file_id=str(raw.get("stems_file_id") or ""),
            lease_expires_at_utc=str(raw.get("lease_expires_at_utc") or ""),
            cancel_requested=bool(raw.get("cancel_requested", False)),
            retry_hint=dict(raw.get("retry_hint") or {}),
        )

    def is_lease_expired(self, now_utc: Optional[datetime] = None) -> bool:
        exp = parse_utc_iso(self.lease_expires_at_utc)
        if exp is None:
            return True
        now = now_utc or datetime.now(timezone.utc)
        return now >= exp


@dataclass
class SlotStatusManifest:
    job_id: str = ""
    job_nonce: str = ""
    worker_id: str = ""
    pipeline_fingerprint: str = ""
    state: str = "idle"  # "idle"|"claimed"|"separating"|"uploading"|"completed"|"failed"|"cancelled"
    sub_stage: str = ""
    pct: float = 0.0
    stems_size: int = 0
    stems_sha256: str = ""
    error_code: Optional[str] = None
    error_detail: Optional[str] = None
    updated_at_utc: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "SlotStatusManifest":
        return cls(
            job_id=str(raw.get("job_id") or ""),
            job_nonce=str(raw.get("job_nonce") or ""),
            worker_id=str(raw.get("worker_id") or ""),
            pipeline_fingerprint=str(raw.get("pipeline_fingerprint") or ""),
            state=str(raw.get("state") or "idle"),
            sub_stage=str(raw.get("sub_stage") or ""),
            pct=float(raw.get("pct") or 0.0),
            stems_size=int(raw.get("stems_size") or 0),
            stems_sha256=str(raw.get("stems_sha256") or ""),
            error_code=raw.get("error_code"),
            error_detail=raw.get("error_detail"),
            updated_at_utc=str(raw.get("updated_at_utc") or ""),
        )


def encode_flac24_bytes(audio: np.ndarray, sr: int) -> Tuple[bytes, float]:
    """Encode stereo float audio (2, N) as lossless 24-bit FLAC with 1-LSB headroom scaling."""
    arr = np.asarray(audio, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] != 2:
        raise ValueError(f"Expected stereo shape (2, N), got {arr.shape}")
    if not np.isfinite(arr).all():
        raise ValueError("non_finite_audio")
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    scale = max(1.0, peak / FLAC_HEADROOM_CEILING)
    scaled_t = (arr / scale).T

    buf = io.BytesIO()
    try:
        sf.write(
            buf,
            scaled_t,
            sr,
            format="FLAC",
            subtype="PCM_24",
            compression_level=FLAC_COMPRESSION_LEVEL,
        )
    except TypeError:
        buf = io.BytesIO()
        sf.write(buf, scaled_t, sr, format="FLAC", subtype="PCM_24")
    return buf.getvalue(), scale


def decode_flac24_bytes(
    data: bytes,
    scale: float,
    expected_sr: int,
    target_samples: Optional[int] = None,
) -> np.ndarray:
    """Decode lossless 24-bit FLAC bytes and restore original scale as stereo float32."""
    if not np.isfinite(scale) or scale <= 0.0:
        raise ValueError(f"Invalid FLAC scale factor: {scale}")
    arr_t, sr = sf.read(io.BytesIO(data), dtype="float64", always_2d=True)
    if sr != expected_sr:
        raise ValueError(f"Sample rate mismatch: expected {expected_sr}, got {sr}")
    if arr_t.shape[1] != 2:
        raise ValueError(f"Expected 2 channels, got {arr_t.shape[1]}")
    out = (arr_t.T * float(scale)).astype(np.float32)
    if target_samples is not None and out.shape[1] != target_samples:
        raise ValueError(f"Sample length mismatch: expected {target_samples}, got {out.shape[1]}")
    if not np.isfinite(out).all():
        raise ValueError("non_finite_audio")
    return out


def _validate_and_read_zip_members(
    zip_path: Path,
    *,
    expected_sha256: Optional[str] = None,
    max_total_bytes: int = MAX_PROTOCOL_ZIP_BYTES,
) -> Dict[str, bytes]:
    if not zip_path.is_file():
        raise ValueError(f"Archive not found: {zip_path}")
    if expected_sha256:
        actual = compute_file_sha256(zip_path)
        if actual != expected_sha256.lower():
            raise ValueError(
                f"SHA-256 mismatch on {zip_path.name}: expected={expected_sha256.lower()} actual={actual}"
            )
    if not zipfile.is_zipfile(str(zip_path)):
        raise ValueError(f"Invalid ZIP archive: {zip_path.name}")

    contents: Dict[str, bytes] = {}
    total_bytes = 0
    with zipfile.ZipFile(str(zip_path), "r") as zf:
        for info in zf.infolist():
            validate_zip_member_safety(info, allow_nested_zip=False)
            if info.is_dir():
                continue
            total_bytes += max(0, int(info.file_size))
            if total_bytes > max_total_bytes:
                raise ValueError("Protocol archive exceeds maximum allowed size.")
            with zf.open(info, "r") as src:
                contents[info.filename] = src.read()
    return contents


def pack_input_archive(
    audio: np.ndarray,
    sr: int,
    dest_zip: Path,
    *,
    job_id: str,
    job_nonce: str,
    engine: str,
    target_samples: int,
) -> Tuple[int, str]:
    flac_bytes, scale = encode_flac24_bytes(audio, sr)
    meta = {
        "job_id": job_id,
        "job_nonce": job_nonce,
        "engine": engine,
        "sample_rate": sr,
        "target_samples": target_samples,
        "scale": scale,
        "pipeline_fingerprint": PIPELINE_FINGERPRINT,
        "protocol_version": PROTOCOL_VERSION,
    }
    dest_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(str(dest_zip), "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("input.flac", flac_bytes)
        zf.writestr("input_meta.json", json.dumps(meta, sort_keys=True).encode("utf-8"))
    size = dest_zip.stat().st_size
    sha256 = compute_file_sha256(dest_zip)
    return size, sha256


def unpack_input_archive(
    zip_path: Path,
    *,
    expected_sha256: Optional[str] = None,
    expected_job_nonce: Optional[str] = None,
) -> Tuple[np.ndarray, Dict[str, Any]]:
    members = _validate_and_read_zip_members(zip_path, expected_sha256=expected_sha256)
    if "input.flac" not in members or "input_meta.json" not in members:
        raise ValueError("Input archive missing required members (input.flac / input_meta.json).")
    meta = json.loads(members["input_meta.json"].decode("utf-8"))
    if expected_job_nonce and str(meta.get("job_nonce") or "") != expected_job_nonce:
        raise ValueError("job_nonce mismatch on input archive.")
    sr = int(meta["sample_rate"])
    target_samples = int(meta["target_samples"])
    scale = float(meta["scale"])
    audio = decode_flac24_bytes(members["input.flac"], scale, sr, target_samples=target_samples)
    return audio, meta


def pack_stems_archive(
    stems: Dict[str, np.ndarray],
    sr: int,
    dest_zip: Path,
    *,
    job_id: str,
    job_nonce: str,
    telemetry: Dict[str, Any],
) -> Tuple[int, str]:
    scales: Dict[str, float] = {}
    encoded: Dict[str, bytes] = {}
    for k in CANONICAL_STEMS:
        if k not in stems:
            raise ValueError(f"Missing canonical stem '{k}' while packing archive.")
        flac_bytes, scale = encode_flac24_bytes(stems[k], sr)
        encoded[k] = flac_bytes
        scales[k] = scale

    full_telemetry = {
        **telemetry,
        "job_id": job_id,
        "job_nonce": job_nonce,
        "sample_rate": sr,
        "protocol_version": PROTOCOL_VERSION,
        "pipeline_fingerprint": str(telemetry.get("pipeline_fingerprint") or PIPELINE_FINGERPRINT),
    }

    dest_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(str(dest_zip), "w", compression=zipfile.ZIP_STORED) as zf:
        for k in CANONICAL_STEMS:
            zf.writestr(f"{k}.flac", encoded[k])
        zf.writestr("scales.json", json.dumps(scales, sort_keys=True).encode("utf-8"))
        zf.writestr("telemetry.json", json.dumps(full_telemetry, sort_keys=True).encode("utf-8"))

    size = dest_zip.stat().st_size
    sha256 = compute_file_sha256(dest_zip)
    return size, sha256


def unpack_stems_archive(
    zip_path: Path,
    *,
    expected_sr: int,
    target_samples: int,
    expected_sha256: Optional[str] = None,
    expected_job_nonce: Optional[str] = None,
    expected_fingerprint: Optional[str] = None,
) -> Tuple[Dict[str, np.ndarray], Dict[str, Any]]:
    members = _validate_and_read_zip_members(zip_path, expected_sha256=expected_sha256)
    if "scales.json" not in members or "telemetry.json" not in members:
        raise ValueError("Stems archive missing scales.json or telemetry.json.")
    scales = json.loads(members["scales.json"].decode("utf-8"))
    telemetry = json.loads(members["telemetry.json"].decode("utf-8"))
    if expected_job_nonce and str(telemetry.get("job_nonce") or "") != expected_job_nonce:
        raise ValueError("job_nonce mismatch on stems archive.")
    if expected_fingerprint:
        actual_fp = str(telemetry.get("pipeline_fingerprint") or "")
        if actual_fp != expected_fingerprint:
            raise ValueError(
                f"pipeline_fingerprint mismatch on stems archive: expected={expected_fingerprint} actual={actual_fp}"
            )

    stems: Dict[str, np.ndarray] = {}
    for k in CANONICAL_STEMS:
        fname = f"{k}.flac"
        if fname not in members or k not in scales:
            raise ValueError(f"Stems archive missing canonical stem '{k}'.")
        stems[k] = decode_flac24_bytes(
            members[fname],
            float(scales[k]),
            expected_sr,
            target_samples=target_samples,
        )
    return stems, telemetry
