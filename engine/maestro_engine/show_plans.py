from __future__ import annotations

import json
import logging
import os
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, Field, field_validator

from .dsp_models import MasterChainSettings
from .stems_catalog import ALL_KNOWN_TRACK_IDS

StageOutputMode = Literal["stereo", "split_lr_guides_left", "split_lr_guides_right"]

logger = logging.getLogger(__name__)

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]+$")


def validate_show_id(show_id: str) -> str:
    if not show_id or not SAFE_ID_RE.match(show_id):
        raise ValueError(f"Identificador de plano de show inválido: '{show_id}'.")
    return show_id


class PartialTrackMixOverride(BaseModel):
    volume: Optional[float] = Field(default=None, ge=0.0, le=1.35)
    pan: Optional[float] = Field(default=None, ge=-1.0, le=1.0)
    muted: Optional[bool] = None
    mono: Optional[bool] = None


class ShowTrackMixDefaults(BaseModel):
    volume: float = Field(default=0.85, ge=0.0, le=1.35)
    pan: float = Field(default=0.0, ge=-1.0, le=1.0)
    muted: bool = False
    mono: bool = False


class ShowSongItem(BaseModel):
    id: str = Field(default_factory=lambda: f"item_{uuid.uuid4().hex[:8]}")
    type: Literal["song"] = "song"
    project_id: str
    cached_title: str = ""
    key: Optional[str] = Field(default=None, max_length=16)
    manual_trim_db: float = Field(default=0.0, ge=-18.0, le=12.0)
    transpose_semitones: Optional[int] = Field(default=None, ge=-6, le=6)
    notes: str = Field(default="", max_length=500)
    mix_overrides: Dict[str, PartialTrackMixOverride] = Field(default_factory=dict)


class ShowDividerItem(BaseModel):
    id: str = Field(default_factory=lambda: f"item_{uuid.uuid4().hex[:8]}")
    type: Literal["divider"] = "divider"
    divider_kind: Literal["section", "break"] = "section"
    label: str = Field(default="Novo Bloco", max_length=80)
    notes: str = Field(default="", max_length=500)


ShowItem = Annotated[Union[ShowSongItem, ShowDividerItem], Field(discriminator="type")]


class ShowPlan(BaseModel):
    schema_version: int = 1
    show_id: str = Field(default_factory=lambda: f"show_{uuid.uuid4().hex[:10]}")
    name: str = Field(min_length=1, max_length=80)
    created_at: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    updated_at: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    master_volume: float = Field(default=0.9, ge=0.0, le=1.2)
    target_lufs: Optional[float] = Field(default=None, ge=-24.0, le=-6.0)
    target_lufs_saved: Optional[float] = Field(default=None, ge=-24.0, le=-6.0)
    auto_advance: bool = False
    auto_advance_countdown_sec: int = Field(default=4, ge=0, le=30)
    keep_guides_on_panic: bool = True
    master_chain: Optional[MasterChainSettings] = None
    stage_output_mode: StageOutputMode = "stereo"
    default_mix: Dict[str, ShowTrackMixDefaults] = Field(default_factory=dict)
    items: List[ShowItem] = Field(default_factory=list)

    @field_validator("show_id")
    @classmethod
    def _check_show_id(cls, value: str) -> str:
        return validate_show_id(value)


def _strip_solo_fields(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure transient solo flags are never persisted in Show Plans."""
    data = dict(raw)
    guide_ids = {"click", "regencia", "regencia_original"}
    def_mix = data.get("default_mix")
    if isinstance(def_mix, dict):
        cleaned_def: Dict[str, Any] = {}
        for k, v in def_mix.items():
            if k in ALL_KNOWN_TRACK_IDS and isinstance(v, dict):
                allowed = {"volume", "pan", "muted"} if k in guide_ids else {"volume", "pan", "muted", "mono"}
                cleaned_def[k] = {fk: fv for fk, fv in v.items() if fk in allowed}
        data["default_mix"] = cleaned_def

    items = data.get("items")
    if isinstance(items, list):
        cleaned_items: List[Any] = []
        for item in items:
            if isinstance(item, dict) and item.get("type") == "song" and isinstance(item.get("mix_overrides"), dict):
                ov: Dict[str, Any] = {}
                for k, v in item["mix_overrides"].items():
                    if k in ALL_KNOWN_TRACK_IDS and isinstance(v, dict):
                        allowed = {"volume", "pan", "muted"} if k in guide_ids else {"volume", "pan", "muted", "mono"}
                        sparse = {fk: fv for fk, fv in v.items() if fk in allowed and fv is not None}
                        if sparse:
                            ov[k] = sparse
                new_item = dict(item)
                new_item["mix_overrides"] = ov
                cleaned_items.append(new_item)
            else:
                cleaned_items.append(item)
        data["items"] = cleaned_items
    return data


def migrate_show_plan(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Idempotently migrate show plan dicts to schema_version=1 and strip transient solo fields."""
    data = _strip_solo_fields(raw)
    version = int(data.get("schema_version") or 1)
    if version < 1:
        data["schema_version"] = 1
    data.setdefault("schema_version", 1)
    data.setdefault("master_volume", 0.9)
    data.setdefault("target_lufs", None)
    data.setdefault("target_lufs_saved", None)
    data.setdefault("auto_advance", False)
    data.setdefault("auto_advance_countdown_sec", 4)
    data.setdefault("keep_guides_on_panic", True)
    data.setdefault("master_chain", None)
    data.setdefault("stage_output_mode", "stereo")
    data.setdefault("default_mix", {})
    data.setdefault("items", [])
    for it in data["items"]:
        if isinstance(it, dict) and it.get("type") == "song":
            it.setdefault("manual_trim_db", 0.0)
            it.setdefault("transpose_semitones", None)
    now = datetime.now(timezone.utc).isoformat()
    data.setdefault("created_at", now)
    data.setdefault("updated_at", now)
    return data


def _show_path(show_id: str, base_dir: Path) -> Path:
    safe_id = validate_show_id(show_id)
    return base_dir / f"{safe_id}.json"


def save_show_plan(plan: ShowPlan, base_dir: Path) -> Path:
    base_dir.mkdir(parents=True, exist_ok=True)
    safe_id = validate_show_id(plan.show_id)
    plan.updated_at = datetime.now(timezone.utc).isoformat()
    # Re-validate after stripping any transient solo values
    cleaned = ShowPlan.model_validate(migrate_show_plan(plan.model_dump()))
    target = base_dir / f"{safe_id}.json"
    tmp = base_dir / f".{safe_id}_{uuid.uuid4().hex[:8]}.json.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(cleaned.model_dump_json(indent=2))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target


def load_show_plan(show_id: str, base_dir: Path) -> ShowPlan:
    path = _show_path(show_id, base_dir)
    if not path.exists():
        raise FileNotFoundError(f"Plano de show '{show_id}' não encontrado.")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Plano de show '{show_id}' inválido: esperado objeto JSON.")
    return ShowPlan.model_validate(migrate_show_plan(raw))


def list_show_plans(base_dir: Path) -> List[ShowPlan]:
    if not base_dir.exists():
        return []
    plans: List[ShowPlan] = []
    for path in base_dir.glob("*.json"):
        if path.name.startswith("."):
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                logger.warning("Skipping non-object show plan %s", path)
                continue
            plans.append(ShowPlan.model_validate(migrate_show_plan(raw)))
        except Exception as exc:
            logger.warning("Failed to load show plan %s: %s", path, exc)
            continue
    plans.sort(key=lambda p: p.updated_at or "", reverse=True)
    return plans


def duplicate_show_plan(show_id: str, base_dir: Path) -> ShowPlan:
    orig = load_show_plan(show_id, base_dir)
    new_items: List[ShowItem] = [
        item.model_copy(deep=True, update={"id": f"item_{uuid.uuid4().hex[:8]}"})
        for item in orig.items
    ]

    base_name = orig.name.strip()
    suffix = " (Cópia)"
    new_name = (base_name[: max(1, 80 - len(suffix))] + suffix) if len(base_name) + len(suffix) > 80 else (base_name + suffix)
    now = datetime.now(timezone.utc).isoformat()
    copy = orig.model_copy(
        deep=True,
        update={
            "schema_version": 1,
            "show_id": f"show_{uuid.uuid4().hex[:10]}",
            "name": new_name,
            "created_at": now,
            "updated_at": now,
            "items": new_items,
        },
    )
    save_show_plan(copy, base_dir)
    return copy


def delete_show_plan(show_id: str, base_dir: Path) -> None:
    path = _show_path(show_id, base_dir)
    if not path.exists():
        raise FileNotFoundError(f"Plano de show '{show_id}' não encontrado.")
    path.unlink()
