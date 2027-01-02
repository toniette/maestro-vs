from __future__ import annotations

import json
import logging
import random
import shutil
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Protocol

import httpx

from .colab_protocol import (
    DRIVE_CACHE_FOLDER_NAME,
    DRIVE_HEARTBEAT_FILENAME,
    DRIVE_JOB_FILENAME,
    DRIVE_META_FILENAME,
    DRIVE_MODELS_FOLDER_NAME,
    DRIVE_QUEUE_FOLDER_NAME,
    DRIVE_ROOT_FOLDER_NAME,
    DRIVE_SLOT_0_FOLDER_NAME,
    DRIVE_STATUS_FILENAME,
    META_SCHEMA_VERSION,
    DriveRootMeta,
    SlotEntry,
    utc_now_iso,
)
from .spec import CASCADE_REQUIRED_ARTIFACTS, PROTOCOL_VERSION

logger = logging.getLogger(__name__)

DRIVE_API_BASE = "https://www.googleapis.com/drive/v3"
DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3"
DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder"
RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024  # 8 MiB (multiple of 256 KiB required by Drive API)
MAX_TRANSIENT_RETRIES = 4


class DriveTransportError(RuntimeError):
    def __init__(self, message: str, *, status_code: Optional[int] = None, reason: str = "") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.reason = reason


class DriveNotFoundError(DriveTransportError):
    pass


class DriveQuotaExceededError(DriveTransportError):
    pass


class DriveAuthError(DriveTransportError):
    pass


class DriveTransientError(DriveTransportError):
    pass


@dataclass
class DriveQuotaInfo:
    limit_bytes: Optional[int]
    usage_bytes: int
    free_bytes: Optional[int]
    unlimited: bool = False


@dataclass
class DriveFileEntry:
    file_id: str
    name: str
    size_bytes: int
    modified_time_utc: str
    trashed: bool = False
    mime_type: str = "application/octet-stream"


class DriveTransport(Protocol):
    def ensure_workspace_layout(self, existing_meta: Optional[DriveRootMeta] = None) -> DriveRootMeta: ...
    def find_root_meta(self) -> Optional[DriveRootMeta]: ...
    def read_json(self, file_id: str) -> Optional[Dict[str, Any]]: ...
    def write_json_in_place(self, file_id: str, payload: Dict[str, Any]) -> None: ...
    def create_binary_file(self, parent_id: str, name: str, mime_type: str = "application/zip") -> str: ...
    def upload_file_in_place(
        self,
        file_id: str,
        local_path: Path,
        mime_type: str = "application/zip",
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int: ...
    def download_file(
        self,
        file_id: str,
        dest_path: Path,
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int: ...
    def delete_file_permanent(self, file_id: str) -> None: ...
    def purge_old_revisions(self, file_id: str, keep_latest: int = 1) -> int: ...
    def get_storage_quota(self) -> DriveQuotaInfo: ...
    def list_children(self, parent_id: str) -> List[DriveFileEntry]: ...
    def stat_file(self, file_id: str) -> DriveFileEntry: ...


def _extract_drive_error_reason(resp: httpx.Response) -> str:
    try:
        err = resp.json().get("error") or {}
        if isinstance(err, dict):
            errors = err.get("errors") or []
            if errors and isinstance(errors[0], dict):
                return str(errors[0].get("reason") or "")
            return str(err.get("status") or "")
    except Exception:
        pass
    return ""


class HttpxDriveTransport:
    """Pure httpx Google Drive v3 REST API transport (zero FUSE, zero google-api-python-client)."""

    def __init__(
        self,
        token_provider: Callable[..., str],
        *,
        http_client: Optional[httpx.Client] = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._token_provider = token_provider
        self._client = http_client or httpx.Client(timeout=httpx.Timeout(60.0, connect=15.0))
        self._sleep = sleep_fn

    def _call_token(self, force_refresh: bool = False) -> str:
        try:
            return self._token_provider(force_refresh=force_refresh)
        except TypeError:
            return self._token_provider()

    def _request(
        self,
        method: str,
        url: str,
        *,
        allow_not_found: bool = False,
        **kwargs: Any,
    ) -> httpx.Response:
        refreshed = False
        attempt = 0
        while True:
            token = self._call_token(force_refresh=False)
            headers = dict(kwargs.pop("headers", {}) or {})
            headers["Authorization"] = f"Bearer {token}"
            try:
                resp = self._client.request(method, url, headers=headers, **kwargs)
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                if attempt < MAX_TRANSIENT_RETRIES:
                    delay = min(16.0, (2 ** attempt) * (0.8 + random.random() * 0.4))
                    attempt += 1
                    self._sleep(delay)
                    continue
                raise DriveTransientError(f"Drive network error: {exc}", reason="network_error") from exc

            if resp.status_code == 401 and not refreshed:
                refreshed = True
                self._call_token(force_refresh=True)
                continue
            if resp.status_code == 401:
                raise DriveAuthError("Drive authentication failed (HTTP 401).", status_code=401, reason="unauthorized")
            if resp.status_code == 404:
                if allow_not_found:
                    return resp
                raise DriveNotFoundError("Drive file not found (HTTP 404).", status_code=404, reason="notFound")
            if resp.status_code == 403:
                reason = _extract_drive_error_reason(resp)
                if reason in ("storageQuotaExceeded", "quotaExceeded"):
                    raise DriveQuotaExceededError(
                        "Google Drive storage quota exceeded.", status_code=403, reason=reason
                    )
                if reason in ("rateLimitExceeded", "userRateLimitExceeded") and attempt < MAX_TRANSIENT_RETRIES:
                    delay = min(16.0, (2 ** attempt) * (0.8 + random.random() * 0.4))
                    attempt += 1
                    self._sleep(delay)
                    continue
                raise DriveTransportError(
                    f"Drive permission error (HTTP 403, {reason}).", status_code=403, reason=reason
                )
            if resp.status_code in (429, 500, 502, 503, 504):
                if attempt < MAX_TRANSIENT_RETRIES:
                    delay = min(16.0, (2 ** attempt) * (0.8 + random.random() * 0.4))
                    attempt += 1
                    self._sleep(delay)
                    continue
                raise DriveTransientError(
                    f"Drive transient error (HTTP {resp.status_code}).",
                    status_code=resp.status_code,
                    reason=_extract_drive_error_reason(resp) or "transient",
                )
            if resp.status_code >= 400:
                raise DriveTransportError(
                    f"Drive API error (HTTP {resp.status_code}).",
                    status_code=resp.status_code,
                    reason=_extract_drive_error_reason(resp),
                )
            return resp

    def _create_folder(self, name: str, parent_id: Optional[str] = None) -> str:
        body: Dict[str, Any] = {"name": name, "mimeType": DRIVE_FOLDER_MIME}
        if parent_id:
            body["parents"] = [parent_id]
        resp = self._request("POST", f"{DRIVE_API_BASE}/files?fields=id", json=body)
        return str(resp.json()["id"])

    def _create_json_file(self, parent_id: str, name: str, initial: Dict[str, Any]) -> str:
        body = {"name": name, "mimeType": "application/json", "parents": [parent_id]}
        resp = self._request("POST", f"{DRIVE_API_BASE}/files?fields=id", json=body)
        fid = str(resp.json()["id"])
        self.write_json_in_place(fid, initial)
        return fid

    def _find_child(self, parent_id: str, name: str, *, mime_type: Optional[str] = None) -> Optional[str]:
        parts = [
            f"'{parent_id}' in parents",
            f"name = '{name}'",
            "trashed = false",
        ]
        if mime_type:
            parts.append(f"mimeType = '{mime_type}'")
        q = " and ".join(parts)
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files",
            params={"q": q, "fields": "files(id,name)", "pageSize": 10},
        )
        files = resp.json().get("files") or []
        return str(files[0]["id"]) if files else None

    def find_root_meta(self) -> Optional[DriveRootMeta]:
        q = f"name = '{DRIVE_ROOT_FOLDER_NAME}' and mimeType = '{DRIVE_FOLDER_MIME}' and trashed = false"
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files",
            params={"q": q, "fields": "files(id,name)", "pageSize": 5},
        )
        folders = resp.json().get("files") or []
        if not folders:
            return None
        root_id = str(folders[0]["id"])
        meta_id = self._find_child(root_id, DRIVE_META_FILENAME)
        if not meta_id:
            return None
        raw = self.read_json(meta_id)
        if not raw:
            return None
        meta = DriveRootMeta.from_dict(raw)
        if not meta.root_folder_id:
            meta.root_folder_id = root_id
        return meta

    def ensure_workspace_layout(self, existing_meta: Optional[DriveRootMeta] = None) -> DriveRootMeta:
        if existing_meta and existing_meta.root_folder_id:
            try:
                st = self.stat_file(existing_meta.root_folder_id)
                if not st.trashed and existing_meta.slots and len(existing_meta.cache_file_ids) == len(CASCADE_REQUIRED_ARTIFACTS):
                    return existing_meta
            except DriveNotFoundError:
                pass

        found = self.find_root_meta()
        if found and found.slots and len(found.cache_file_ids) == len(CASCADE_REQUIRED_ARTIFACTS):
            return found

        root_id = self._create_folder(DRIVE_ROOT_FOLDER_NAME)
        queue_id = self._create_folder(DRIVE_QUEUE_FOLDER_NAME, root_id)
        slot0_id = self._create_folder(DRIVE_SLOT_0_FOLDER_NAME, queue_id)
        cache_id = self._create_folder(DRIVE_CACHE_FOLDER_NAME, root_id)
        models_id = self._create_folder(DRIVE_MODELS_FOLDER_NAME, cache_id)

        hb_id = self._create_json_file(root_id, DRIVE_HEARTBEAT_FILENAME, {})
        job_id = self._create_json_file(slot0_id, DRIVE_JOB_FILENAME, {"state": "idle", "cancel_requested": False})
        status_id = self._create_json_file(slot0_id, DRIVE_STATUS_FILENAME, {"state": "idle"})

        cache_file_ids: Dict[str, str] = {}
        for fname in CASCADE_REQUIRED_ARTIFACTS:
            cache_file_ids[fname] = self.create_binary_file(models_id, fname, mime_type="application/octet-stream")

        meta = DriveRootMeta(
            schema_version=META_SCHEMA_VERSION,
            protocol_version=PROTOCOL_VERSION,
            root_folder_id=root_id,
            heartbeat_file_id=hb_id,
            queue_folder_id=queue_id,
            cache_folder_id=models_id,
            slots=[SlotEntry(slot_id="slot_0", job_file_id=job_id, status_file_id=status_id)],
            cache_file_ids=cache_file_ids,
        )
        self._create_json_file(root_id, DRIVE_META_FILENAME, meta.to_dict())
        return meta

    def read_json(self, file_id: str) -> Optional[Dict[str, Any]]:
        resp = self._request("GET", f"{DRIVE_API_BASE}/files/{file_id}?alt=media")
        if not resp.content:
            return None
        try:
            data = resp.json()
            return data if isinstance(data, dict) else None
        except ValueError:
            return None

    def write_json_in_place(self, file_id: str, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._request(
            "PATCH",
            f"{DRIVE_UPLOAD_BASE}/files/{file_id}?uploadType=media",
            content=raw,
            headers={"Content-Type": "application/json; charset=UTF-8"},
        )

    def create_binary_file(self, parent_id: str, name: str, mime_type: str = "application/zip") -> str:
        body = {"name": name, "mimeType": mime_type, "parents": [parent_id]}
        resp = self._request("POST", f"{DRIVE_API_BASE}/files?fields=id", json=body)
        return str(resp.json()["id"])

    def upload_file_in_place(
        self,
        file_id: str,
        local_path: Path,
        mime_type: str = "application/zip",
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        total = local_path.stat().st_size
        if total == 0:
            self._request(
                "PATCH",
                f"{DRIVE_UPLOAD_BASE}/files/{file_id}?uploadType=media",
                content=b"",
                headers={"Content-Type": mime_type},
            )
            if progress_cb:
                progress_cb(0, 0)
            return 0

        init_resp = self._request(
            "PATCH",
            f"{DRIVE_UPLOAD_BASE}/files/{file_id}?uploadType=resumable",
            headers={
                "X-Upload-Content-Type": mime_type,
                "X-Upload-Content-Length": str(total),
            },
        )
        upload_url = init_resp.headers.get("Location")
        if not upload_url:
            # Fallback to direct media upload for small files / mock servers
            data = local_path.read_bytes()
            self._request(
                "PATCH",
                f"{DRIVE_UPLOAD_BASE}/files/{file_id}?uploadType=media",
                content=data,
                headers={"Content-Type": mime_type},
            )
            if progress_cb:
                progress_cb(total, total)
            return total

        offset = 0
        with open(local_path, "rb") as fh:
            while offset < total:
                chunk = fh.read(RESUMABLE_CHUNK_BYTES)
                if not chunk:
                    break
                end = offset + len(chunk) - 1
                resp = self._client.put(
                    upload_url,
                    content=chunk,
                    headers={
                        "Content-Length": str(len(chunk)),
                        "Content-Range": f"bytes {offset}-{end}/{total}",
                        "Content-Type": mime_type,
                    },
                )
                if resp.status_code not in (200, 201, 308):
                    raise DriveTransportError(
                        f"Resumable upload failed (HTTP {resp.status_code}).",
                        status_code=resp.status_code,
                    )
                offset += len(chunk)
                if progress_cb:
                    progress_cb(offset, total)
        return total

    def download_file(
        self,
        file_id: str,
        dest_path: Path,
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        token = self._call_token(force_refresh=False)
        written = 0
        with self._client.stream(
            "GET",
            f"{DRIVE_API_BASE}/files/{file_id}?alt=media",
            headers={"Authorization": f"Bearer {token}"},
        ) as resp:
            if resp.status_code == 404:
                raise DriveNotFoundError("Drive file not found during download.", status_code=404)
            if resp.status_code == 401:
                raise DriveAuthError("Drive auth error during download.", status_code=401)
            if resp.status_code >= 400:
                raise DriveTransportError(
                    f"Drive download failed (HTTP {resp.status_code}).",
                    status_code=resp.status_code,
                )
            total = int(resp.headers.get("Content-Length") or 0)
            with open(dest_path, "wb") as dst:
                for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                    if not chunk:
                        continue
                    dst.write(chunk)
                    written += len(chunk)
                    if progress_cb:
                        progress_cb(written, max(total, written))
        return written

    def delete_file_permanent(self, file_id: str) -> None:
        self._request("DELETE", f"{DRIVE_API_BASE}/files/{file_id}", allow_not_found=True)

    def purge_old_revisions(self, file_id: str, keep_latest: int = 1) -> int:
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files/{file_id}/revisions",
            params={"fields": "revisions(id,keepForever)"},
            allow_not_found=True,
        )
        if resp.status_code == 404:
            return 0
        revs = resp.json().get("revisions") or []
        if len(revs) <= keep_latest:
            return 0
        deleted = 0
        for rev in revs[:-keep_latest]:
            rev_id = rev.get("id")
            if not rev_id or rev.get("keepForever"):
                continue
            self._request(
                "DELETE",
                f"{DRIVE_API_BASE}/files/{file_id}/revisions/{rev_id}",
                allow_not_found=True,
            )
            deleted += 1
        return deleted

    def get_storage_quota(self) -> DriveQuotaInfo:
        resp = self._request("GET", f"{DRIVE_API_BASE}/about", params={"fields": "storageQuota"})
        sq = resp.json().get("storageQuota") or {}
        usage = int(sq.get("usage") or 0)
        raw_limit = sq.get("limit")
        if raw_limit is None:
            return DriveQuotaInfo(limit_bytes=None, usage_bytes=usage, free_bytes=None, unlimited=True)
        limit = int(raw_limit)
        return DriveQuotaInfo(
            limit_bytes=limit,
            usage_bytes=usage,
            free_bytes=max(0, limit - usage),
            unlimited=False,
        )

    def list_children(self, parent_id: str) -> List[DriveFileEntry]:
        q = f"'{parent_id}' in parents and trashed = false"
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files",
            params={
                "q": q,
                "fields": "files(id,name,size,modifiedTime,trashed,mimeType)",
                "pageSize": 200,
            },
        )
        out: List[DriveFileEntry] = []
        for f in resp.json().get("files") or []:
            out.append(
                DriveFileEntry(
                    file_id=str(f["id"]),
                    name=str(f.get("name") or ""),
                    size_bytes=int(f.get("size") or 0),
                    modified_time_utc=str(f.get("modifiedTime") or ""),
                    trashed=bool(f.get("trashed", False)),
                    mime_type=str(f.get("mimeType") or "application/octet-stream"),
                )
            )
        return out

    def stat_file(self, file_id: str) -> DriveFileEntry:
        resp = self._request(
            "GET",
            f"{DRIVE_API_BASE}/files/{file_id}",
            params={"fields": "id,name,size,modifiedTime,trashed,mimeType"},
        )
        f = resp.json()
        return DriveFileEntry(
            file_id=str(f["id"]),
            name=str(f.get("name") or ""),
            size_bytes=int(f.get("size") or 0),
            modified_time_utc=str(f.get("modifiedTime") or ""),
            trashed=bool(f.get("trashed", False)),
            mime_type=str(f.get("mimeType") or "application/octet-stream"),
        )


class LocalFakeDriveTransport:
    """Offline filesystem-backed DriveTransport double for unit & integration tests."""

    def __init__(self, root_dir: Path, *, limit_bytes: int = 15 * 1024**3, usage_bytes: int = 0) -> None:
        self.root_dir = Path(root_dir)
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._files: Dict[str, Dict[str, Any]] = {}
        self._limit_bytes: Optional[int] = limit_bytes
        self._usage_bytes: int = usage_bytes
        self.deleted_ids: List[str] = []
        self.trashed_ids: List[str] = []
        self.meta_file_id: Optional[str] = None

    def set_quota(self, limit_bytes: Optional[int], usage_bytes: int = 0) -> None:
        with self._lock:
            self._limit_bytes = limit_bytes
            self._usage_bytes = usage_bytes

    def set_modified_time(self, file_id: str, iso_utc: str) -> None:
        with self._lock:
            if file_id in self._files:
                self._files[file_id]["modified_time_utc"] = iso_utc

    def trash_file(self, file_id: str) -> None:
        with self._lock:
            if file_id in self._files:
                self._files[file_id]["trashed"] = True
                self.trashed_ids.append(file_id)

    def _new_id(self, prefix: str = "f") -> str:
        return f"{prefix}_{uuid.uuid4().hex[:10]}"

    def _path_for(self, file_id: str) -> Path:
        return self.root_dir / f"{file_id}.bin"

    def _register(self, name: str, parent_id: Optional[str], mime_type: str) -> str:
        fid = self._new_id("d" if mime_type == DRIVE_FOLDER_MIME else "f")
        self._files[fid] = {
            "id": fid,
            "name": name,
            "parent_id": parent_id,
            "mime_type": mime_type,
            "size_bytes": 0,
            "modified_time_utc": utc_now_iso(),
            "trashed": False,
        }
        if mime_type != DRIVE_FOLDER_MIME:
            self._path_for(fid).write_bytes(b"")
        return fid

    def find_root_meta(self) -> Optional[DriveRootMeta]:
        with self._lock:
            if not self.meta_file_id or self.meta_file_id not in self._files:
                return None
            entry = self._files[self.meta_file_id]
            if entry["trashed"]:
                return None
            raw = self.read_json(self.meta_file_id)
            return DriveRootMeta.from_dict(raw) if raw else None

    def ensure_workspace_layout(self, existing_meta: Optional[DriveRootMeta] = None) -> DriveRootMeta:
        with self._lock:
            if existing_meta and existing_meta.root_folder_id in self._files:
                if not self._files[existing_meta.root_folder_id]["trashed"]:
                    return existing_meta
            found = self.find_root_meta()
            if found:
                return found

            root_id = self._register(DRIVE_ROOT_FOLDER_NAME, None, DRIVE_FOLDER_MIME)
            queue_id = self._register(DRIVE_QUEUE_FOLDER_NAME, root_id, DRIVE_FOLDER_MIME)
            slot0_id = self._register(DRIVE_SLOT_0_FOLDER_NAME, queue_id, DRIVE_FOLDER_MIME)
            cache_id = self._register(DRIVE_CACHE_FOLDER_NAME, root_id, DRIVE_FOLDER_MIME)
            models_id = self._register(DRIVE_MODELS_FOLDER_NAME, cache_id, DRIVE_FOLDER_MIME)

            hb_id = self._register(DRIVE_HEARTBEAT_FILENAME, root_id, "application/json")
            job_id = self._register(DRIVE_JOB_FILENAME, slot0_id, "application/json")
            status_id = self._register(DRIVE_STATUS_FILENAME, slot0_id, "application/json")
            self.write_json_in_place(hb_id, {})
            self.write_json_in_place(job_id, {"state": "idle", "cancel_requested": False})
            self.write_json_in_place(status_id, {"state": "idle"})

            cache_file_ids: Dict[str, str] = {}
            for fname in CASCADE_REQUIRED_ARTIFACTS:
                cache_file_ids[fname] = self._register(fname, models_id, "application/octet-stream")

            meta = DriveRootMeta(
                schema_version=META_SCHEMA_VERSION,
                protocol_version=PROTOCOL_VERSION,
                root_folder_id=root_id,
                heartbeat_file_id=hb_id,
                queue_folder_id=queue_id,
                cache_folder_id=models_id,
                slots=[SlotEntry(slot_id="slot_0", job_file_id=job_id, status_file_id=status_id)],
                cache_file_ids=cache_file_ids,
            )
            meta_id = self._register(DRIVE_META_FILENAME, root_id, "application/json")
            self.write_json_in_place(meta_id, meta.to_dict())
            self.meta_file_id = meta_id
            return meta

    def read_json(self, file_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            if file_id not in self._files:
                raise DriveNotFoundError(f"Missing fake file: {file_id}", status_code=404)
            raw = self._path_for(file_id).read_bytes()
            if not raw:
                return None
            return json.loads(raw.decode("utf-8"))

    def write_json_in_place(self, file_id: str, payload: Dict[str, Any]) -> None:
        with self._lock:
            if file_id not in self._files:
                raise DriveNotFoundError(f"Missing fake file: {file_id}", status_code=404)
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self._path_for(file_id).write_bytes(data)
            self._files[file_id]["size_bytes"] = len(data)
            self._files[file_id]["modified_time_utc"] = utc_now_iso()

    def create_binary_file(self, parent_id: str, name: str, mime_type: str = "application/zip") -> str:
        with self._lock:
            return self._register(name, parent_id, mime_type)

    def upload_file_in_place(
        self,
        file_id: str,
        local_path: Path,
        mime_type: str = "application/zip",
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        with self._lock:
            if file_id not in self._files:
                raise DriveNotFoundError(f"Missing fake file: {file_id}", status_code=404)
            shutil.copy2(local_path, self._path_for(file_id))
            sz = self._path_for(file_id).stat().st_size
            self._files[file_id]["size_bytes"] = sz
            self._files[file_id]["modified_time_utc"] = utc_now_iso()
        if progress_cb:
            progress_cb(sz, sz)
        return sz

    def download_file(
        self,
        file_id: str,
        dest_path: Path,
        progress_cb: Optional[Callable[[int, int], None]] = None,
    ) -> int:
        with self._lock:
            if file_id not in self._files:
                raise DriveNotFoundError(f"Missing fake file: {file_id}", status_code=404)
            src = self._path_for(file_id)
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest_path)
            sz = dest_path.stat().st_size
        if progress_cb:
            progress_cb(sz, sz)
        return sz

    def delete_file_permanent(self, file_id: str) -> None:
        with self._lock:
            if file_id in self._files:
                self._files.pop(file_id, None)
                self._path_for(file_id).unlink(missing_ok=True)
                self.deleted_ids.append(file_id)

    def purge_old_revisions(self, file_id: str, keep_latest: int = 1) -> int:
        return 0

    def get_storage_quota(self) -> DriveQuotaInfo:
        with self._lock:
            if self._limit_bytes is None:
                return DriveQuotaInfo(limit_bytes=None, usage_bytes=self._usage_bytes, free_bytes=None, unlimited=True)
            return DriveQuotaInfo(
                limit_bytes=self._limit_bytes,
                usage_bytes=self._usage_bytes,
                free_bytes=max(0, self._limit_bytes - self._usage_bytes),
                unlimited=False,
            )

    def list_children(self, parent_id: str) -> List[DriveFileEntry]:
        with self._lock:
            return [
                DriveFileEntry(
                    file_id=f["id"],
                    name=f["name"],
                    size_bytes=f["size_bytes"],
                    modified_time_utc=f["modified_time_utc"],
                    trashed=f["trashed"],
                    mime_type=f["mime_type"],
                )
                for f in self._files.values()
                if f["parent_id"] == parent_id and not f["trashed"]
            ]

    def stat_file(self, file_id: str) -> DriveFileEntry:
        with self._lock:
            f = self._files.get(file_id)
            if not f:
                raise DriveNotFoundError(f"Missing fake file: {file_id}", status_code=404)
            return DriveFileEntry(
                file_id=f["id"],
                name=f["name"],
                size_bytes=f["size_bytes"],
                modified_time_utc=f["modified_time_utc"],
                trashed=f["trashed"],
                mime_type=f["mime_type"],
            )
