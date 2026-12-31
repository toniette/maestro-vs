from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import tempfile
import uuid
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Literal, Optional

from .archive_utils import STREAM_CHUNK_BYTES, inspect_show_backup_archive, validate_zip_member_safety
from .models import ProjectMap, migrate_project_map
from .pipeline import (
    ensure_regencia_wav_materialized,
    get_project_dir,
    load_project_map,
    save_project_map,
    validate_project_id,
)
from .show_plans import ShowPlan, ShowSongItem, load_show_plan, migrate_show_plan, save_show_plan, validate_show_id

logger = logging.getLogger(__name__)

BACKUP_FORMAT_VERSION = 1
MAX_PROJECT_SCHEMA_VERSION = 5
MAX_SHOW_SCHEMA_VERSION = 1


@dataclass
class BackupExportResult:
    zip_path: Path
    size_bytes: int
    missing_project_ids: List[str]
    warnings: List[str]


@dataclass
class BackupImportResult:
    show: ShowPlan
    imported_project_ids: List[str]
    warnings: List[str]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(STREAM_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def export_show_backup(
    show_id: str,
    mode: Literal["metadata", "full"],
    out_path: Path,
    shows_dir: Path,
    projects_dir: Path,
    include_raw_stems: bool = False,
) -> BackupExportResult:
    """
    Export a portable .maestroshow.zip archive in either 'metadata' or 'full' mode.
    - Flushes ensure_regencia_wav_materialized() before packing each song in mode='full'.
    - Excludes transpositions/ and resets cached_transpositions=[] in archived project.json copies.
    - Omits source.* and raw_stems/ unless include_raw_stems=True.
    - Writes manifest.json with per-file streaming SHA-256 digests and atomically replaces out_path.
    """
    plan = load_show_plan(show_id, shows_dir)
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_zip = out_path.parent / f".backup_{uuid.uuid4().hex[:8]}.zip.tmp"

    missing_ids: List[str] = []
    warnings: List[str] = []
    hashes: Dict[str, str] = {}

    unique_pids: List[str] = []
    for it in plan.items:
        if isinstance(it, ShowSongItem) and it.project_id not in unique_pids:
            unique_pids.append(it.project_id)

    try:
        with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
            # 1) Write show.json
            show_bytes = plan.model_dump_json(indent=2).encode("utf-8")
            zf.writestr("show.json", show_bytes)
            hashes["show.json"] = _sha256_bytes(show_bytes)

            # 2) Write projects (metadata-only or full WAVs)
            for pid in unique_pids:
                try:
                    proj = load_project_map(pid, base_dir=projects_dir)
                    pdir = get_project_dir(pid, base_dir=projects_dir)
                except (FileNotFoundError, ValueError):
                    missing_ids.append(pid)
                    warnings.append(f"Música ausente na biblioteca: {pid}")
                    continue

                if mode == "full":
                    try:
                        ensure_regencia_wav_materialized(pid, base_dir=projects_dir)
                    except Exception as exc:
                        warnings.append(f"Aviso ao preparar Regência de {proj.title}: {exc}")

                # Reset cached_transpositions in archived copy (transpositions/ excluded by design)
                proj_copy = proj.model_copy(deep=True)
                proj_copy.cached_transpositions = []
                proj_copy.transpose_semitones = 0
                proj_bytes = proj_copy.model_dump_json(indent=2).encode("utf-8")
                arc_proj = f"projects/{pid}/project.json"
                zf.writestr(arc_proj, proj_bytes)
                hashes[arc_proj] = _sha256_bytes(proj_bytes)

                if mode == "full":
                    tracks_dir = pdir / "tracks"
                    if tracks_dir.exists():
                        for wav in sorted(tracks_dir.iterdir()):
                            if wav.is_file() and wav.suffix.lower() == ".wav":
                                arc_name = f"projects/{pid}/tracks/{wav.name}"
                                zf.write(wav, arcname=arc_name)
                                hashes[arc_name] = _sha256_file(wav)

                    if include_raw_stems:
                        for src in sorted(pdir.glob("source.*")):
                            if src.is_file():
                                arc_name = f"projects/{pid}/{src.name}"
                                zf.write(src, arcname=arc_name)
                                hashes[arc_name] = _sha256_file(src)
                        raw_dir = pdir / "raw_stems"
                        if raw_dir.exists():
                            for rw in sorted(raw_dir.iterdir()):
                                if rw.is_file():
                                    arc_name = f"projects/{pid}/raw_stems/{rw.name}"
                                    zf.write(rw, arcname=arc_name)
                                    hashes[arc_name] = _sha256_file(rw)

            manifest = {
                "format_version": BACKUP_FORMAT_VERSION,
                "project_schema_version": MAX_PROJECT_SCHEMA_VERSION,
                "show_schema_version": MAX_SHOW_SCHEMA_VERSION,
                "mode": mode,
                "include_raw_stems": bool(include_raw_stems),
                "exported_at": datetime.now(timezone.utc).isoformat(),
                "show_id": plan.show_id,
                "show_name": plan.name,
                "missing_project_ids": missing_ids,
                "files": hashes,
            }
            zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))

        with open(tmp_zip, "rb") as f:
            os.fsync(f.fileno())
        os.replace(tmp_zip, out_path)
    except BaseException:
        if tmp_zip.exists():
            try:
                tmp_zip.unlink()
            except OSError:
                pass
        raise

    return BackupExportResult(
        zip_path=out_path,
        size_bytes=out_path.stat().st_size,
        missing_project_ids=missing_ids,
        warnings=warnings,
    )


def import_show_backup(
    zip_path: Path,
    shows_dir: Path,
    projects_dir: Path,
    conflict_policy: Literal["create_new", "skip_existing"] = "create_new",
) -> BackupImportResult:
    """
    Validate and restore a .maestroshow.zip archive into shows_dir and projects_dir.
    - Enforces inspect_show_backup_archive() limits & safety checks.
    - Checks schema versions (project <= 5, show <= 1).
    - Verifies every SHA-256 digest before committing any project/show files.
    - Runs migrate_project_map() and migrate_show_plan().
    - Default conflict_policy='create_new' remaps IDs so existing library projects are never overwritten.
    """
    zip_path = Path(zip_path)
    projects_dir = Path(projects_dir)
    shows_dir = Path(shows_dir)
    inspect_show_backup_archive(zip_path, dest_dir=projects_dir)

    warnings: List[str] = []
    imported_project_ids: List[str] = []

    with tempfile.TemporaryDirectory(prefix="maestro_restore_") as tmpdir:
        tmp = Path(tmpdir)
        with zipfile.ZipFile(zip_path, "r") as zf:
            names = set(zf.namelist())
            if "manifest.json" not in names or "show.json" not in names:
                raise ValueError("Pacote do show inválido: manifest.json ou show.json ausente.")

            manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            if not isinstance(manifest, dict):
                raise ValueError("Pacote do show inválido: manifest.json corrompido.")
            if int(manifest.get("format_version") or 0) > BACKUP_FORMAT_VERSION:
                raise ValueError("Este pacote foi criado em uma versão mais recente do MaestroVS.")
            if int(manifest.get("project_schema_version") or 0) > MAX_PROJECT_SCHEMA_VERSION:
                raise ValueError("Versão de projeto incompatível neste pacote do show.")
            if int(manifest.get("show_schema_version") or 0) > MAX_SHOW_SCHEMA_VERSION:
                raise ValueError("Versão de plano de show incompatível neste pacote do show.")

            raw_files = manifest.get("files")
            if not isinstance(raw_files, dict):
                raise ValueError("Pacote do show inválido: lista de integridade ausente.")
            expected_hashes: Dict[str, str] = {
                str(k).replace("\\", "/"): str(v) for k, v in raw_files.items()
            }
            extracted_relpaths: set[str] = set()
            total_extracted = 0
            max_total = 16 * 1024 * 1024 * 1024
            for info in zf.infolist():
                validate_zip_member_safety(info, allow_nested_zip=False)
                if info.is_dir():
                    continue
                norm = info.filename.replace("\\", "/")
                if "__MACOSX/" in norm or Path(norm).name.startswith("._"):
                    continue
                if norm != "manifest.json" and norm not in expected_hashes:
                    raise ValueError(
                        f"Arquivo não listado no manifesto de integridade: '{norm}'."
                    )
                dest = (tmp / norm).resolve()
                if not dest.is_relative_to(tmp.resolve()):
                    raise ValueError(f"Caminho inseguro detectado no pacote: {info.filename}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                h = hashlib.sha256()
                with zf.open(info, "r") as src, open(dest, "wb") as dst:
                    while True:
                        chunk = src.read(STREAM_CHUNK_BYTES)
                        if not chunk:
                            break
                        total_extracted += len(chunk)
                        if total_extracted > max_total:
                            raise ValueError("Tamanho real do pacote excede o limite seguro de 16 GB.")
                        h.update(chunk)
                        dst.write(chunk)
                if norm != "manifest.json":
                    extracted_relpaths.add(norm)
                    actual = h.hexdigest()
                    if actual != expected_hashes[norm]:
                        raise ValueError(
                            f"Falha na verificação de integridade do arquivo '{norm}'."
                        )

        # Enforce exact manifest hash set coverage
        if extracted_relpaths != set(expected_hashes.keys()):
            missing = sorted(set(expected_hashes.keys()) - extracted_relpaths)
            extra = sorted(extracted_relpaths - set(expected_hashes.keys()))
            if missing:
                raise ValueError(f"Arquivo esperado ausente no pacote: {missing[0]}")
            raise ValueError(f"Arquivo não listado no manifesto de integridade: '{extra[0]}'.")

        # Validate show.json FIRST before writing any project files
        raw_show = json.loads((tmp / "show.json").read_text(encoding="utf-8"))
        if not isinstance(raw_show, dict):
            raise ValueError("Pacote do show inválido: show.json corrompido.")
        raw_show_check = dict(raw_show)
        old_show_id_raw = str(raw_show_check.get("show_id") or "")
        try:
            old_show_id = validate_show_id(old_show_id_raw)
        except ValueError:
            old_show_id = ""
            raw_show_check["show_id"] = f"show_{uuid.uuid4().hex[:10]}"
        ShowPlan.model_validate(migrate_show_plan(raw_show_check))

        # Pre-validate all project manifests & compute ID remaps before staging
        projects_dir.mkdir(parents=True, exist_ok=True)
        staged_specs: List[tuple[Path, str, ProjectMap]] = []
        pid_remap: Dict[str, str] = {}
        proj_root = tmp / "projects"
        if proj_root.exists():
            for psub in sorted(proj_root.iterdir()):
                if not psub.is_dir():
                    continue
                pj = psub / "project.json"
                if not pj.exists():
                    continue
                raw_proj = json.loads(pj.read_text(encoding="utf-8"))
                if not isinstance(raw_proj, dict):
                    raise ValueError(f"Projeto inválido no pacote: {psub.name}")
                old_pid_raw = str(raw_proj.get("project_id") or psub.name)
                try:
                    old_pid = validate_project_id(old_pid_raw, base_dir=projects_dir)
                except ValueError:
                    old_pid = ""
                if old_pid:
                    target_dir = projects_dir / old_pid
                    if target_dir.exists():
                        if conflict_policy == "skip_existing":
                            pid_remap[old_pid_raw] = old_pid
                            warnings.append(f"Música existente mantida: {raw_proj.get('title', old_pid)}")
                            continue
                        new_pid = f"vs_{uuid.uuid4().hex[:10]}"
                    else:
                        new_pid = old_pid
                else:
                    new_pid = f"vs_{uuid.uuid4().hex[:10]}"

                pid_remap[old_pid_raw] = new_pid
                raw_proj["project_id"] = new_pid
                raw_proj["cached_transpositions"] = []
                raw_proj["transpose_semitones"] = 0
                migrated = migrate_project_map(raw_proj)
                proj_obj = ProjectMap.model_validate(migrated)
                staged_specs.append((psub, new_pid, proj_obj))

        # Build final show object before committing any files to destination
        if conflict_policy == "create_new" or not old_show_id or (shows_dir / f"{old_show_id}.json").exists():
            raw_show["show_id"] = f"show_{uuid.uuid4().hex[:10]}"
        else:
            raw_show["show_id"] = old_show_id
        for it in raw_show.get("items") or []:
            if isinstance(it, dict) and it.get("type") == "song":
                old_p = it.get("project_id")
                if old_p in pid_remap:
                    it["project_id"] = pid_remap[old_p]
        show_obj = ShowPlan.model_validate(migrate_show_plan(raw_show))

        # Stage each project on destination filesystem, then atomically replace with rollback on failure
        committed_dirs: List[Path] = []
        stage_dirs: List[Path] = []
        try:
            for psub, new_pid, proj_obj in staged_specs:
                dest_dir = get_project_dir(new_pid, base_dir=projects_dir)
                stage_dir = projects_dir / f".stage_restore_{new_pid}_{uuid.uuid4().hex[:8]}"
                stage_dirs.append(stage_dir)
                stage_dir.mkdir(parents=True, exist_ok=True)
                for sub_name in ("tracks", "raw_stems"):
                    src_sub = psub / sub_name
                    if src_sub.exists():
                        shutil.copytree(src_sub, stage_dir / sub_name, dirs_exist_ok=True)
                for src_file in psub.glob("source.*"):
                    if src_file.is_file():
                        shutil.copy2(src_file, stage_dir / src_file.name)
                proj_tmp = stage_dir / "project.json"
                with open(proj_tmp, "w", encoding="utf-8") as f:
                    f.write(proj_obj.model_dump_json(indent=2))
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(stage_dir, dest_dir)
                stage_dirs.remove(stage_dir)
                committed_dirs.append(dest_dir)
                imported_project_ids.append(new_pid)

            save_show_plan(show_obj, shows_dir)
        except BaseException:
            for sd in stage_dirs:
                shutil.rmtree(sd, ignore_errors=True)
            for cd in committed_dirs:
                shutil.rmtree(cd, ignore_errors=True)
            raise

    return BackupImportResult(
        show=show_obj,
        imported_project_ids=imported_project_ids,
        warnings=warnings,
    )
