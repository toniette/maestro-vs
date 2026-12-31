from __future__ import annotations

import os
import posixpath
import shutil
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Set

AUDIO_EXTENSIONS: Set[str] = {".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aiff", ".aif"}
MAX_ARCHIVE_AUDIO_FILES: int = 64
MAX_ARCHIVE_UNCOMPRESSED_BYTES: int = 4 * 1024 * 1024 * 1024  # 4 GiB
STREAM_CHUNK_BYTES: int = 1024 * 1024  # 1 MiB

_IGNORED_FILENAMES: Set[str] = {".ds_store", "thumbs.db", "desktop.ini"}
_S_IFLNK = 0o120000
_S_IFMT = 0o170000


@dataclass
class ZipInspectionResult:
    audio_members: List[zipfile.ZipInfo]
    ignored_count: int
    total_declared_bytes: int


def is_ignored_archive_member(name: str) -> bool:
    """Return True for directory entries, macOS/Windows junk files, and non-audio files."""
    if not name or name.endswith("/") or name.endswith("\\"):
        return True
    norm = name.replace("\\", "/")
    parts = [p for p in norm.split("/") if p]
    if not parts:
        return True
    if "__MACOSX" in parts:
        return True
    basename = parts[-1]
    if basename.startswith("._") or basename.lower() in _IGNORED_FILENAMES:
        return True
    ext = Path(basename).suffix.lower()
    return ext not in AUDIO_EXTENSIONS


def validate_zip_member_safety(info: zipfile.ZipInfo, allow_nested_zip: bool = False) -> None:
    raw_name = info.filename
    norm = raw_name.replace("\\", "/")

    # Reject absolute paths or Windows drive letters
    if norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha()):
        raise ValueError(f"Arquivo compactado inválido: caminho absoluto não permitido ({raw_name}).")

    # Reject path traversal segments
    parts = norm.split("/")
    if any(p == ".." for p in parts):
        raise ValueError(f"Arquivo compactado inválido: caminho inseguro detectado ({raw_name}).")

    cleaned = posixpath.normpath(norm)
    if cleaned.startswith("../") or cleaned == ".." or cleaned.startswith("/"):
        raise ValueError(f"Arquivo compactado inválido: caminho inseguro detectado ({raw_name}).")

    # Reject symlinks inside zip
    mode = (info.external_attr >> 16) & _S_IFMT
    if mode == _S_IFLNK:
        raise ValueError(f"Arquivo compactado inválido: links simbólicos não são permitidos ({raw_name}).")

    # Reject encrypted / password-protected entries
    if info.flag_bits & 0x1:
        raise ValueError(
            f"O arquivo compactado contém itens protegidos por senha ({Path(raw_name).name}). Extraia antes de importar."
        )

    # Reject nested zip archives (unless explicitly allowed or ignored OS junk)
    if not allow_nested_zip and not any(p == "__MACOSX" for p in parts) and not Path(norm).name.startswith("._"):
        if Path(norm).suffix.lower() == ".zip":
            raise ValueError(
                f"Arquivo compactado dentro de outro ZIP não é suportado ({Path(norm).name}). Extraia antes de importar."
            )


def _validate_member_safety(info: zipfile.ZipInfo) -> None:
    validate_zip_member_safety(info, allow_nested_zip=False)


SHOW_BACKUP_ALLOWED_EXTS: Set[str] = {".json", ".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aiff", ".aif"}


@dataclass
class ShowBackupInspectionResult:
    members: List[zipfile.ZipInfo]
    total_declared_bytes: int
    audio_count: int


def inspect_show_backup_archive(
    zip_path: Path,
    max_files: int = 2000,
    max_uncompressed_bytes: int = 16 * 1024 * 1024 * 1024,
    max_compression_ratio: float = 100.0,
    dest_dir: Optional[Path] = None,
) -> ShowBackupInspectionResult:
    """
    Validate a .maestroshow.zip archive permitting .json + audio files and 0-audio metadata backups.
    Enforces member safety, file count cap, uncompressed size cap, ratio bomb defense, and disk space.
    """
    if not zip_path.exists() or not zip_path.is_file():
        raise ValueError(f"Arquivo de pacote não encontrado: {zip_path.name}")
    if not zipfile.is_zipfile(str(zip_path)):
        raise ValueError(f"O arquivo '{zip_path.name}' não é um pacote válido.")

    members: List[zipfile.ZipInfo] = []
    total_declared_bytes = 0
    audio_count = 0

    with zipfile.ZipFile(str(zip_path), "r") as zf:
        for info in zf.infolist():
            validate_zip_member_safety(info, allow_nested_zip=False)
            if info.is_dir():
                continue
            norm = info.filename.replace("\\", "/")
            if "__MACOSX/" in norm or Path(norm).name.startswith("._"):
                continue
            ext = Path(norm).suffix.lower()
            if ext not in SHOW_BACKUP_ALLOWED_EXTS:
                raise ValueError(f"Tipo de arquivo não permitido no pacote do show: {info.filename}")
            file_sz = max(0, int(info.file_size))
            comp_sz = max(1, int(info.compress_size))
            if file_sz > 1024 * 1024 and (file_sz / comp_sz) > max_compression_ratio:
                raise ValueError(
                    f"Taxa de compressão suspeita detectada no pacote ({info.filename})."
                )
            total_declared_bytes += file_sz
            if total_declared_bytes > max_uncompressed_bytes:
                raise ValueError("O pacote descompactado excede o limite seguro de 16 GB.")
            members.append(info)
            if len(members) > max_files:
                raise ValueError(f"O pacote excede o limite de {max_files} arquivos.")
            if ext in AUDIO_EXTENSIONS:
                audio_count += 1

    check_dir = dest_dir if dest_dir is not None else zip_path.parent
    check_dir = Path(check_dir)
    if not check_dir.exists():
        check_dir = check_dir.parent if check_dir.parent.exists() else zip_path.parent
    free_bytes = shutil.disk_usage(check_dir).free
    if total_declared_bytes > 0 and free_bytes < int(total_declared_bytes * 1.05):
        raise ValueError("Espaço livre insuficiente em disco para importar este pacote do show.")

    return ShowBackupInspectionResult(
        members=members,
        total_declared_bytes=total_declared_bytes,
        audio_count=audio_count,
    )


def inspect_zip_archive(zip_path: Path) -> ZipInspectionResult:
    """
    Validate a ZIP archive's central directory before any extraction.
    Raises ValueError with a friendly PT-BR message if unsafe or exceeding limits.
    """
    if not zip_path.exists() or not zip_path.is_file():
        raise ValueError(f"Arquivo ZIP não encontrado: {zip_path.name}")
    if not zipfile.is_zipfile(str(zip_path)):
        raise ValueError(f"O arquivo '{zip_path.name}' não é um ZIP válido.")

    audio_members: List[zipfile.ZipInfo] = []
    ignored_count = 0
    total_declared_bytes = 0

    with zipfile.ZipFile(str(zip_path), "r") as zf:
        for info in zf.infolist():
            _validate_member_safety(info)
            if is_ignored_archive_member(info.filename):
                if not info.is_dir():
                    ignored_count += 1
                continue
            audio_members.append(info)
            total_declared_bytes += max(0, int(info.file_size))
            if len(audio_members) > MAX_ARCHIVE_AUDIO_FILES:
                raise ValueError(
                    f"O pacote possui mais de {MAX_ARCHIVE_AUDIO_FILES} arquivos de áudio. Reduza a seleção e tente novamente."
                )
            if total_declared_bytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES:
                raise ValueError(
                    "O pacote descompactado excede o limite de 4 GB. Escolha arquivos menores ou importe diretamente da pasta."
                )

    if not audio_members:
        raise ValueError("Nenhum arquivo de áudio suportado foi encontrado dentro do ZIP.")

    return ZipInspectionResult(
        audio_members=audio_members,
        ignored_count=ignored_count,
        total_declared_bytes=total_declared_bytes,
    )


def extract_zip_member_streaming(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    dest_path: Path,
    bytes_remaining: int,
    min_free_disk_bytes: int,
) -> int:
    """
    Extract a single ZIP member via chunked streaming while enforcing a hard uncompressed
    byte ceiling (defends against forged ZipInfo sizes / zip bombs) and free-disk check.
    """
    _validate_member_safety(info)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    disk_dir = dest_path.parent
    free_bytes = shutil.disk_usage(disk_dir).free
    if free_bytes < min_free_disk_bytes:
        raise ValueError(
            f"Espaço livre insuficiente em disco ({free_bytes / (1024**3):.2f} GiB livres)."
        )

    written = 0
    try:
        with zf.open(info, "r") as src, open(dest_path, "wb") as dst:
            while True:
                chunk = src.read(STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                written += len(chunk)
                if written > bytes_remaining:
                    raise ValueError(
                        "O tamanho real dos arquivos dentro do ZIP excede o limite seguro de 4 GB."
                    )
                dst.write(chunk)
    except Exception:
        if dest_path.exists():
            try:
                os.remove(dest_path)
            except OSError:
                pass
        raise

    return written
