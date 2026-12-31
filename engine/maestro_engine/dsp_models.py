from __future__ import annotations

import hashlib
import json
import math
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .dsp_contract_gen import (
    MASTER_BOUNDS,
    MASTER_IDX,
    MASTER_PARAM_COUNT,
    STEM_TYPE_TO_INDEX,
    STRIP_BOUNDS,
    STRIP_IDX,
    STRIP_PARAM_COUNT,
)

TrackInsertId = Literal["polish", "eq", "gate", "comp"]
MasterInsertId = Literal["tape", "eq", "buscomp", "multiband"]
EqFilterSlope = Literal["6db", "12db", "lr12", "18db", "24db", "lr24", "36db", "48db"]
EqBandFilterType = Literal["bell", "low_shelf", "high_shelf", "notch"]
EqSatMode = Literal["tube", "transistor"]

DEFAULT_TRACK_INSERT_ORDER: List[TrackInsertId] = ["polish", "eq", "gate", "comp"]
DEFAULT_MASTER_ORDER: List[MasterInsertId] = ["tape", "eq", "buscomp", "multiband"]

TRACK_INSERT_TO_INDEX: Dict[str, int] = {
    "polish": 0,
    "eq": 1,
    "gate": 2,
    "comp": 3,
}

MASTER_INSERT_TO_INDEX: Dict[str, int] = {
    "tape": 0,
    "eq": 1,
    "buscomp": 2,
    "multiband": 3,
}

EQ_SLOPE_TO_INDEX: Dict[str, int] = {
    "6db": 0,
    "12db": 1,
    "lr12": 2,
    "18db": 3,
    "24db": 4,
    "lr24": 5,
    "48db": 6,
    "36db": 7,
}


def _canonicalize_eq_slope(slope: str) -> EqFilterSlope:
    if slope == "lr12":
        return "12db"
    if slope == "lr24":
        return "24db"
    if slope in ("6db", "12db", "18db", "24db", "36db", "48db"):
        return slope  # type: ignore[return-value]
    return "18db"

EQ_BAND_TYPE_TO_INDEX: Dict[str, int] = {
    "bell": 0,
    "low_shelf": 1,
    "high_shelf": 2,
    "notch": 3,
}

EQ_SAT_MODE_TO_INDEX: Dict[str, int] = {
    "tube": 0,
    "transistor": 1,
}


def _bound(table: Dict[str, tuple[float, float, float]], name: str) -> tuple[float, float, float]:
    return table[name]


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


class EqBandParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    hz: float = Field(default=1000.0, ge=20.0, le=16000.0)
    gain_db: float = Field(default=0.0, ge=-24.0, le=24.0)
    q: float = Field(default=1.0, ge=0.4, le=30.0)
    filter_type: EqBandFilterType = "bell"


def _default_eq_bands() -> List[EqBandParams]:
    return [
        EqBandParams(hz=100.0, gain_db=0.0, q=1.0),
        EqBandParams(hz=400.0, gain_db=0.0, q=1.0),
        EqBandParams(hz=1800.0, gain_db=0.0, q=1.0),
        EqBandParams(hz=6500.0, gain_db=0.0, q=1.0),
    ]


_BAND_HZ_BOUNDS = (
    (20.0, 400.0),
    (120.0, 1200.0),
    (600.0, 6000.0),
    (2000.0, 16000.0),
)


class PolimentoParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    amount: float = Field(default=0.0, ge=0.0, le=1.0)
    tune_hz: float = Field(default=0.0, ge=0.0, le=8000.0)
    body: float = Field(default=0.0, ge=0.0, le=1.0)
    punch: float = Field(default=0.0, ge=-1.0, le=1.0)
    de_harsh: float = Field(default=0.0, ge=0.0, le=1.0)
    reverb_send_override: float = Field(default=0.0, ge=0.0, le=0.5)
    auto_makeup: bool = True

    @model_validator(mode="before")
    @classmethod
    def _migrate_reverb_override(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        ov = data.get("reverb_send_override")
        if ov is not None and float(ov) < 0.0:
            return {**data, "reverb_send_override": 0.0}
        return data

    @field_validator("tune_hz", mode="before")
    @classmethod
    def _normalize_tune_hz(cls, v: Any) -> float:
        if v is None:
            return 0.0
        fv = float(v)
        if not math.isfinite(fv) or fv < 0.0:
            return fv
        if fv < 800.0:
            return 0.0
        return _clamp(fv, 1000.0, 8000.0)


class EqParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    hpf_enabled: Optional[bool] = None
    hpf_hz: float = Field(
        default=_bound(STRIP_BOUNDS, "EQ_HPF_HZ")[2],
        ge=_bound(STRIP_BOUNDS, "EQ_HPF_HZ")[0],
        le=_bound(STRIP_BOUNDS, "EQ_HPF_HZ")[1],
    )
    hpf_slope: EqFilterSlope = "18db"
    lpf_enabled: Optional[bool] = None
    lpf_hz: float = Field(
        default=_bound(STRIP_BOUNDS, "EQ_LPF_HZ")[2],
        ge=_bound(STRIP_BOUNDS, "EQ_LPF_HZ")[0],
        le=_bound(STRIP_BOUNDS, "EQ_LPF_HZ")[1],
    )
    lpf_slope: EqFilterSlope = "18db"
    sat_enabled: Optional[bool] = None
    sat_drive: float = Field(default=0.0, ge=0.0, le=1.0)
    sat_mode: EqSatMode = "transistor"
    auto_makeup: bool = True
    bands: List[EqBandParams] = Field(default_factory=_default_eq_bands, min_length=4, max_length=4)

    @model_validator(mode="before")
    @classmethod
    def _migrate_legacy(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        if "bands" in data:
            return data
        legacy_keys = {"low_db", "mid_hz", "mid_db", "mid_q", "high_db"}
        if not any(k in data for k in legacy_keys):
            return data
        bands = [
            {"hz": 100.0, "gain_db": _clamp(data.get("low_db", 0.0), -24.0, 24.0), "q": 1.0},
            {"hz": 400.0, "gain_db": 0.0, "q": 1.0},
            {"hz": 1800.0, "gain_db": 0.0, "q": 1.0},
            {"hz": 6500.0, "gain_db": _clamp(data.get("high_db", 0.0), -24.0, 24.0), "q": 1.0},
        ]
        mid_hz = float(data.get("mid_hz", 1000.0))
        mid_db = _clamp(data.get("mid_db", 0.0), -24.0, 24.0)
        mid_q = _clamp(data.get("mid_q", 1.0), 0.4, 6.0)
        if mid_hz < 1000.0:
            bands[1] = {"hz": _clamp(mid_hz, 120.0, 1200.0), "gain_db": mid_db, "q": mid_q}
        else:
            bands[2] = {"hz": _clamp(mid_hz, 600.0, 6000.0), "gain_db": mid_db, "q": mid_q}
        migrated: Dict[str, Any] = {
            "enabled": bool(data.get("enabled", False)),
            "hpf_hz": _clamp(data.get("hpf_hz", 20.0), 20.0, 400.0),
            "lpf_hz": _clamp(data.get("lpf_hz", 20000.0), 1500.0, 20000.0),
            "bands": bands,
        }
        for flag in ("hpf_enabled", "lpf_enabled", "sat_enabled", "hpf_slope", "lpf_slope"):
            if flag in data:
                migrated[flag] = data[flag]
        return migrated

    @model_validator(mode="after")
    def _validate_bands(self) -> "EqParams":
        self.hpf_slope = _canonicalize_eq_slope(self.hpf_slope)
        self.lpf_slope = _canonicalize_eq_slope(self.lpf_slope)
        if self.hpf_enabled is None:
            self.hpf_enabled = self.hpf_hz > 20.5
        if self.lpf_enabled is None:
            self.lpf_enabled = self.lpf_hz < 19900.0
        if self.sat_enabled is None:
            self.sat_enabled = self.sat_drive > 0.005
        for i, b in enumerate(self.bands):
            lo, hi = _BAND_HZ_BOUNDS[i]
            if not (lo <= b.hz <= hi):
                raise ValueError(f"EQ band {i + 1} hz ({b.hz}) fora do intervalo [{lo}, {hi}].")
            if not (-24.0 <= b.gain_db <= 24.0):
                raise ValueError(f"EQ band {i + 1} gain_db ({b.gain_db}) fora de [-24, 24].")
        return self


class GateParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    threshold_db: float = Field(default=-48.0, ge=-70.0, le=-10.0)
    range_db: float = Field(default=-12.0, ge=-36.0, le=0.0)
    attack_ms: float = Field(default=3.0, ge=0.5, le=30.0)
    hold_ms: float = Field(default=40.0, ge=5.0, le=250.0)
    release_ms: float = Field(default=120.0, ge=20.0, le=500.0)


class CompParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    threshold_db: float = Field(default=-16.0, ge=-40.0, le=0.0)
    ratio: float = Field(default=3.0, ge=1.0, le=20.0)
    knee_db: float = Field(default=4.0, ge=0.0, le=12.0)
    attack_ms: float = Field(default=10.0, ge=0.5, le=100.0)
    release_ms: float = Field(default=120.0, ge=20.0, le=1000.0)
    makeup_db: float = Field(default=0.0, ge=-6.0, le=18.0)
    peak_clamp: bool = False
    auto_makeup: bool = True


class TrackDspSettings(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    customized: bool = False
    insert_order: List[TrackInsertId] = Field(
        default_factory=lambda: list(DEFAULT_TRACK_INSERT_ORDER)
    )
    polish: PolimentoParams = Field(default_factory=PolimentoParams)
    eq: EqParams = Field(default_factory=EqParams)
    gate: GateParams = Field(default_factory=GateParams)
    comp: CompParams = Field(default_factory=CompParams)

    @model_validator(mode="after")
    def _validate_insert_order(self) -> "TrackDspSettings":
        if len(self.insert_order) != 4 or set(self.insert_order) != set(DEFAULT_TRACK_INSERT_ORDER):
            raise ValueError(
                f"insert_order inválido ({self.insert_order}): deve ser permutação de {DEFAULT_TRACK_INSERT_ORDER}."
            )
        return self

    def is_active(self) -> bool:
        return bool(
            self.enabled
            and (
                (
                    self.polish.enabled
                    and (
                        self.polish.amount > 1e-4
                        or self.polish.body > 1e-4
                        or abs(self.polish.punch) > 1e-4
                        or self.polish.de_harsh > 1e-4
                        or self.polish.reverb_send_override > 1e-4
                    )
                )
                or self.eq.enabled
                or self.gate.enabled
                or self.comp.enabled
            )
        )

    def to_strip_param_array(self, stem_type: str) -> List[float]:
        arr = [0.0] * STRIP_PARAM_COUNT
        stem_idx = float(STEM_TYPE_TO_INDEX.get(stem_type, STEM_TYPE_TO_INDEX["music"]))
        arr[STRIP_IDX["ENABLED"]] = 1.0 if self.enabled else 0.0
        arr[STRIP_IDX["STEM_TYPE"]] = stem_idx
        arr[STRIP_IDX["POLISH_ENABLED"]] = 1.0 if self.polish.enabled else 0.0
        arr[STRIP_IDX["POLISH_AMOUNT"]] = float(self.polish.amount)
        arr[STRIP_IDX["EQ_ENABLED"]] = 1.0 if self.eq.enabled else 0.0
        arr[STRIP_IDX["EQ_HPF_HZ"]] = (
            float(self.eq.hpf_hz) if (self.eq.hpf_enabled and self.eq.hpf_hz > 20.5) else 20.0
        )
        arr[STRIP_IDX["EQ_HPF_SLOPE"]] = float(EQ_SLOPE_TO_INDEX[self.eq.hpf_slope])
        arr[STRIP_IDX["EQ_LPF_HZ"]] = (
            float(self.eq.lpf_hz) if (self.eq.lpf_enabled and self.eq.lpf_hz < 19900.0) else 20000.0
        )
        arr[STRIP_IDX["EQ_LPF_SLOPE"]] = float(EQ_SLOPE_TO_INDEX[self.eq.lpf_slope])
        arr[STRIP_IDX["EQ_SAT_DRIVE"]] = (
            float(self.eq.sat_drive) if (self.eq.sat_enabled and self.eq.sat_drive > 0.005) else 0.0
        )
        arr[STRIP_IDX["EQ_SAT_MODE"]] = float(EQ_SAT_MODE_TO_INDEX[self.eq.sat_mode])
        for i, b in enumerate(self.eq.bands):
            n = i + 1
            arr[STRIP_IDX[f"EQ_B{n}_HZ"]] = float(b.hz)
            arr[STRIP_IDX[f"EQ_B{n}_DB"]] = float(b.gain_db)
            arr[STRIP_IDX[f"EQ_B{n}_Q"]] = float(b.q)
            arr[STRIP_IDX[f"EQ_B{n}_TYPE"]] = float(EQ_BAND_TYPE_TO_INDEX[b.filter_type])
        arr[STRIP_IDX["GATE_ENABLED"]] = 1.0 if self.gate.enabled else 0.0
        arr[STRIP_IDX["GATE_THRESHOLD_DB"]] = float(self.gate.threshold_db)
        arr[STRIP_IDX["GATE_RANGE_DB"]] = float(self.gate.range_db)
        arr[STRIP_IDX["GATE_ATTACK_MS"]] = float(self.gate.attack_ms)
        arr[STRIP_IDX["GATE_HOLD_MS"]] = float(self.gate.hold_ms)
        arr[STRIP_IDX["GATE_RELEASE_MS"]] = float(self.gate.release_ms)
        arr[STRIP_IDX["COMP_ENABLED"]] = 1.0 if self.comp.enabled else 0.0
        arr[STRIP_IDX["COMP_THRESHOLD_DB"]] = float(self.comp.threshold_db)
        arr[STRIP_IDX["COMP_RATIO"]] = float(self.comp.ratio)
        arr[STRIP_IDX["COMP_KNEE_DB"]] = float(self.comp.knee_db)
        arr[STRIP_IDX["COMP_ATTACK_MS"]] = float(self.comp.attack_ms)
        arr[STRIP_IDX["COMP_RELEASE_MS"]] = float(self.comp.release_ms)
        arr[STRIP_IDX["COMP_MAKEUP_DB"]] = float(self.comp.makeup_db)
        arr[STRIP_IDX["COMP_PEAK_CLAMP"]] = 1.0 if self.comp.peak_clamp else 0.0
        arr[STRIP_IDX["POLISH_REVERB_SEND_OVERRIDE"]] = float(self.polish.reverb_send_override)
        arr[STRIP_IDX["POLISH_AUTO_MAKEUP"]] = 1.0 if self.polish.auto_makeup else 0.0
        arr[STRIP_IDX["POLISH_BODY"]] = float(self.polish.body)
        arr[STRIP_IDX["POLISH_PUNCH"]] = float(self.polish.punch)
        arr[STRIP_IDX["POLISH_DEHARSH"]] = float(self.polish.de_harsh)
        arr[STRIP_IDX["POLISH_TUNE_HZ"]] = float(self.polish.tune_hz)
        arr[STRIP_IDX["EQ_AUTO_MAKEUP"]] = 1.0 if self.eq.auto_makeup else 0.0
        arr[STRIP_IDX["COMP_AUTO_MAKEUP"]] = 1.0 if self.comp.auto_makeup else 0.0
        for slot_i, mod_id in enumerate(self.insert_order):
            arr[STRIP_IDX[f"ORDER_SLOT_{slot_i}"]] = float(TRACK_INSERT_TO_INDEX[mod_id])
        return arr


class MasterEqParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    hpf_enabled: Optional[bool] = None
    hpf_hz: float = Field(
        default=_bound(MASTER_BOUNDS, "EQ_HPF_HZ")[2],
        ge=_bound(MASTER_BOUNDS, "EQ_HPF_HZ")[0],
        le=_bound(MASTER_BOUNDS, "EQ_HPF_HZ")[1],
    )
    hpf_slope: EqFilterSlope = "18db"
    lpf_enabled: Optional[bool] = None
    lpf_hz: float = Field(
        default=_bound(MASTER_BOUNDS, "EQ_LPF_HZ")[2],
        ge=_bound(MASTER_BOUNDS, "EQ_LPF_HZ")[0],
        le=_bound(MASTER_BOUNDS, "EQ_LPF_HZ")[1],
    )
    lpf_slope: EqFilterSlope = "18db"
    sat_enabled: Optional[bool] = None
    sat_drive: float = Field(default=0.0, ge=0.0, le=1.0)
    sat_mode: EqSatMode = "tube"
    auto_makeup: bool = True
    bands: List[EqBandParams] = Field(default_factory=_default_eq_bands, min_length=4, max_length=4)

    @model_validator(mode="before")
    @classmethod
    def _migrate_legacy(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        if "bands" in data:
            return data
        legacy_keys = {"low_cut_hz", "tilt_db", "low_db", "high_db"}
        if not any(k in data for k in legacy_keys):
            return data
        tilt = float(data.get("tilt_db", 0.0))
        low_db = float(data.get("low_db", 0.0))
        high_db = float(data.get("high_db", 0.0))
        migrated: Dict[str, Any] = {
            "enabled": bool(data.get("enabled", False)),
            "hpf_hz": _clamp(data.get("low_cut_hz", data.get("hpf_hz", 20.0)), 20.0, 400.0),
            "lpf_hz": _clamp(data.get("lpf_hz", 20000.0), 1500.0, 20000.0),
            "bands": [
                {"hz": 100.0, "gain_db": _clamp(low_db - 0.5 * tilt, -24.0, 24.0), "q": 1.0},
                {"hz": 400.0, "gain_db": 0.0, "q": 1.0},
                {"hz": 1800.0, "gain_db": 0.0, "q": 1.0},
                {"hz": 6500.0, "gain_db": _clamp(high_db + 0.5 * tilt, -24.0, 24.0), "q": 1.0},
            ],
        }
        for flag in ("hpf_enabled", "lpf_enabled", "sat_enabled", "hpf_slope", "lpf_slope"):
            if flag in data:
                migrated[flag] = data[flag]
        return migrated

    @model_validator(mode="after")
    def _validate_bands(self) -> "MasterEqParams":
        self.hpf_slope = _canonicalize_eq_slope(self.hpf_slope)
        self.lpf_slope = _canonicalize_eq_slope(self.lpf_slope)
        if self.hpf_enabled is None:
            self.hpf_enabled = self.hpf_hz > 20.5
        if self.lpf_enabled is None:
            self.lpf_enabled = self.lpf_hz < 19900.0
        if self.sat_enabled is None:
            self.sat_enabled = self.sat_drive > 0.005
        for i, b in enumerate(self.bands):
            lo, hi = _BAND_HZ_BOUNDS[i]
            if not (lo <= b.hz <= hi):
                raise ValueError(f"Master EQ band {i + 1} hz ({b.hz}) fora do intervalo [{lo}, {hi}].")
            if not (-24.0 <= b.gain_db <= 24.0):
                raise ValueError(f"Master EQ band {i + 1} gain_db ({b.gain_db}) fora de [-24, 24].")
        return self


class MasterBandParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    threshold_db: float = Field(default=-6.0, ge=-36.0, le=0.0)
    ratio: float = Field(default=4.0, ge=1.0, le=20.0)
    attack_ms: float = Field(default=8.0, ge=0.5, le=100.0)
    release_ms: float = Field(default=110.0, ge=20.0, le=1000.0)
    makeup_db: float = Field(default=0.0, ge=-6.0, le=12.0)


class MasterTapeParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    drive: float = Field(default=0.25, ge=0.0, le=1.0)
    tone: float = Field(default=0.0, ge=-1.0, le=1.0)
    width: float = Field(default=1.0, ge=0.0, le=2.0)
    mono_bass_enabled: Optional[bool] = None
    mono_bass_hz: float = Field(default=120.0, ge=20.0, le=250.0)
    auto_makeup: bool = True

    @model_validator(mode="after")
    def _resolve_flags(self) -> "MasterTapeParams":
        if self.mono_bass_enabled is None:
            self.mono_bass_enabled = self.mono_bass_hz > 20.5
        return self


class MasterBusCompParams(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    threshold_db: float = Field(default=-12.0, ge=-30.0, le=0.0)
    ratio: float = Field(default=2.0, ge=1.5, le=10.0)
    attack_ms: float = Field(default=10.0, ge=0.1, le=30.0)
    release_ms: float = Field(default=300.0, ge=50.0, le=1200.0)
    makeup_db: float = Field(default=0.0, ge=-6.0, le=12.0)
    sc_hpf_enabled: Optional[bool] = None
    sc_hpf_hz: float = Field(default=80.0, ge=20.0, le=250.0)
    mix: float = Field(default=1.0, ge=0.0, le=1.0)
    auto_makeup: bool = True

    @model_validator(mode="after")
    def _resolve_flags(self) -> "MasterBusCompParams":
        if self.sc_hpf_enabled is None:
            self.sc_hpf_enabled = self.sc_hpf_hz > 20.5
        return self


class MasterChainSettings(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    enabled: bool = False
    customized: bool = False
    master_order: List[MasterInsertId] = Field(
        default_factory=lambda: list(DEFAULT_MASTER_ORDER)
    )
    tape: MasterTapeParams = Field(default_factory=MasterTapeParams)
    eq: MasterEqParams = Field(default_factory=MasterEqParams)
    bus_comp: MasterBusCompParams = Field(default_factory=MasterBusCompParams)
    mb_enabled: bool = False
    mb_auto_makeup: bool = True
    mb_f_low_hz: float = Field(
        default=_bound(MASTER_BOUNDS, "MB_F_LOW_HZ")[2],
        ge=_bound(MASTER_BOUNDS, "MB_F_LOW_HZ")[0],
        le=_bound(MASTER_BOUNDS, "MB_F_LOW_HZ")[1],
    )
    mb_f_mid_hz: float = Field(
        default=_bound(MASTER_BOUNDS, "MB_F_MID_HZ")[2],
        ge=_bound(MASTER_BOUNDS, "MB_F_MID_HZ")[0],
        le=_bound(MASTER_BOUNDS, "MB_F_MID_HZ")[1],
    )
    mb_f_high_hz: float = Field(
        default=_bound(MASTER_BOUNDS, "MB_F_HIGH_HZ")[2],
        ge=_bound(MASTER_BOUNDS, "MB_F_HIGH_HZ")[0],
        le=_bound(MASTER_BOUNDS, "MB_F_HIGH_HZ")[1],
    )
    band_low: MasterBandParams = Field(
        default_factory=lambda: MasterBandParams(threshold_db=-6.0, ratio=4.0, attack_ms=12.0, release_ms=140.0)
    )
    band_mid: MasterBandParams = Field(
        default_factory=lambda: MasterBandParams(threshold_db=-6.0, ratio=4.0, attack_ms=9.0, release_ms=120.0)
    )
    band_high_mid: MasterBandParams = Field(
        default_factory=lambda: MasterBandParams(threshold_db=-6.0, ratio=4.0, attack_ms=6.0, release_ms=95.0)
    )
    band_high: MasterBandParams = Field(
        default_factory=lambda: MasterBandParams(threshold_db=-6.0, ratio=4.0, attack_ms=4.0, release_ms=80.0)
    )
    limiter_enabled: bool = True
    limiter_ceiling_dbtp: float = Field(default=-1.0, ge=-6.0, le=-0.1)
    max_boost_db: float = Field(default=6.0, ge=0.0, le=9.0)

    @model_validator(mode="before")
    @classmethod
    def _migrate_legacy_master_order(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        order = out.get("master_order")
        if isinstance(order, list) and len(order) == 2:
            if order == ["eq", "multiband"]:
                out["master_order"] = ["tape", "eq", "buscomp", "multiband"]
            elif order == ["multiband", "eq"]:
                out["master_order"] = ["tape", "multiband", "buscomp", "eq"]
        # Legacy 3-band -> 4-band migration
        if "band_high_mid" not in out and "band_mid" in out:
            out["band_high_mid"] = dict(out["band_mid"]) if isinstance(out["band_mid"], dict) else out["band_mid"]
        if "mb_f_mid_hz" not in out and ("mb_f_low_hz" in out or "mb_f_high_hz" in out):
            fl = _clamp(out.get("mb_f_low_hz", 160.0), 60.0, 600.0)
            fh = _clamp(out.get("mb_f_high_hz", 3500.0), 1200.0, 12000.0)
            lo_m = max(250.0, fl * 1.5)
            hi_m = min(3000.0, fh / 1.5)
            geom = round((fl * fh) ** 0.5)
            fm = _clamp(geom, lo_m, max(lo_m, hi_m))
            out["mb_f_low_hz"] = fl
            out["mb_f_mid_hz"] = fm
            out["mb_f_high_hz"] = _clamp(max(fh, fm * 1.5), 1200.0, 12000.0)
        if "mb_f_low_hz" in out:
            out["mb_f_low_hz"] = _clamp(out["mb_f_low_hz"], 60.0, 600.0)
        if "mb_f_high_hz" in out:
            out["mb_f_high_hz"] = _clamp(out["mb_f_high_hz"], 1200.0, 12000.0)
        return out

    @model_validator(mode="after")
    def _validate_invariants(self) -> "MasterChainSettings":
        if len(self.master_order) != 4 or set(self.master_order) != set(DEFAULT_MASTER_ORDER):
            raise ValueError(
                f"master_order inválido ({self.master_order}): deve ser permutação de {DEFAULT_MASTER_ORDER}."
            )
        if self.mb_f_mid_hz < 1.5 * self.mb_f_low_hz:
            raise ValueError(
                f"mb_f_mid_hz ({self.mb_f_mid_hz}) deve ser >= 1.5 * mb_f_low_hz ({1.5 * self.mb_f_low_hz})."
            )
        if self.mb_f_high_hz < 1.5 * self.mb_f_mid_hz:
            raise ValueError(
                f"mb_f_high_hz ({self.mb_f_high_hz}) deve ser >= 1.5 * mb_f_mid_hz ({1.5 * self.mb_f_mid_hz})."
            )
        if self.enabled:
            self.limiter_enabled = True
        return self

    def to_master_param_array(self) -> List[float]:
        arr = [0.0] * MASTER_PARAM_COUNT
        arr[MASTER_IDX["ENABLED"]] = 1.0 if self.enabled else 0.0
        arr[MASTER_IDX["EQ_ENABLED"]] = 1.0 if self.eq.enabled else 0.0
        arr[MASTER_IDX["EQ_HPF_HZ"]] = (
            float(self.eq.hpf_hz) if (self.eq.hpf_enabled and self.eq.hpf_hz > 20.5) else 20.0
        )
        arr[MASTER_IDX["EQ_HPF_SLOPE"]] = float(EQ_SLOPE_TO_INDEX[self.eq.hpf_slope])
        arr[MASTER_IDX["EQ_LPF_HZ"]] = (
            float(self.eq.lpf_hz) if (self.eq.lpf_enabled and self.eq.lpf_hz < 19900.0) else 20000.0
        )
        arr[MASTER_IDX["EQ_LPF_SLOPE"]] = float(EQ_SLOPE_TO_INDEX[self.eq.lpf_slope])
        arr[MASTER_IDX["EQ_SAT_DRIVE"]] = (
            float(self.eq.sat_drive) if (self.eq.sat_enabled and self.eq.sat_drive > 0.005) else 0.0
        )
        arr[MASTER_IDX["EQ_SAT_MODE"]] = float(EQ_SAT_MODE_TO_INDEX[self.eq.sat_mode])
        for i, b in enumerate(self.eq.bands):
            n = i + 1
            arr[MASTER_IDX[f"EQ_B{n}_HZ"]] = float(b.hz)
            arr[MASTER_IDX[f"EQ_B{n}_DB"]] = float(b.gain_db)
            arr[MASTER_IDX[f"EQ_B{n}_Q"]] = float(b.q)
            arr[MASTER_IDX[f"EQ_B{n}_TYPE"]] = float(EQ_BAND_TYPE_TO_INDEX[b.filter_type])
        arr[MASTER_IDX["MB_ENABLED"]] = 1.0 if self.mb_enabled else 0.0
        arr[MASTER_IDX["MB_F_LOW_HZ"]] = float(self.mb_f_low_hz)
        arr[MASTER_IDX["MB_F_MID_HZ"]] = float(self.mb_f_mid_hz)
        arr[MASTER_IDX["MB_F_HIGH_HZ"]] = float(self.mb_f_high_hz)
        for prefix, b in (
            ("BAND_LOW", self.band_low),
            ("BAND_MID", self.band_mid),
            ("BAND_HIGH_MID", self.band_high_mid),
            ("BAND_HIGH", self.band_high),
        ):
            arr[MASTER_IDX[f"{prefix}_THRESHOLD_DB"]] = float(b.threshold_db)
            arr[MASTER_IDX[f"{prefix}_RATIO"]] = float(b.ratio)
            arr[MASTER_IDX[f"{prefix}_ATTACK_MS"]] = float(b.attack_ms)
            arr[MASTER_IDX[f"{prefix}_RELEASE_MS"]] = float(b.release_ms)
            arr[MASTER_IDX[f"{prefix}_MAKEUP_DB"]] = float(b.makeup_db)
        arr[MASTER_IDX["LIMITER_ENABLED"]] = 1.0 if (self.enabled or self.limiter_enabled) else 0.0
        arr[MASTER_IDX["LIMITER_CEILING_DBTP"]] = float(self.limiter_ceiling_dbtp)
        for slot_i, mod_id in enumerate(self.master_order):
            arr[MASTER_IDX[f"ORDER_SLOT_{slot_i}"]] = float(MASTER_INSERT_TO_INDEX[mod_id])
        arr[MASTER_IDX["TAPE_ENABLED"]] = 1.0 if self.tape.enabled else 0.0
        arr[MASTER_IDX["TAPE_DRIVE"]] = float(self.tape.drive)
        arr[MASTER_IDX["TAPE_TONE"]] = float(self.tape.tone)
        arr[MASTER_IDX["STEREO_WIDTH"]] = float(self.tape.width)
        arr[MASTER_IDX["MONO_BASS_HZ"]] = (
            float(self.tape.mono_bass_hz)
            if (self.tape.mono_bass_enabled and self.tape.mono_bass_hz > 20.5)
            else 20.0
        )
        arr[MASTER_IDX["BUS_COMP_ENABLED"]] = 1.0 if self.bus_comp.enabled else 0.0
        arr[MASTER_IDX["BUS_COMP_THRESHOLD_DB"]] = float(self.bus_comp.threshold_db)
        arr[MASTER_IDX["BUS_COMP_RATIO"]] = float(self.bus_comp.ratio)
        arr[MASTER_IDX["BUS_COMP_ATTACK_MS"]] = float(self.bus_comp.attack_ms)
        arr[MASTER_IDX["BUS_COMP_RELEASE_MS"]] = float(self.bus_comp.release_ms)
        arr[MASTER_IDX["BUS_COMP_MAKEUP_DB"]] = float(self.bus_comp.makeup_db)
        arr[MASTER_IDX["BUS_COMP_SC_HPF_HZ"]] = (
            float(self.bus_comp.sc_hpf_hz)
            if (self.bus_comp.sc_hpf_enabled and self.bus_comp.sc_hpf_hz > 20.5)
            else 20.0
        )
        arr[MASTER_IDX["BUS_COMP_MIX"]] = float(self.bus_comp.mix)
        arr[MASTER_IDX["TAPE_AUTO_MAKEUP"]] = 1.0 if self.tape.auto_makeup else 0.0
        arr[MASTER_IDX["EQ_AUTO_MAKEUP"]] = 1.0 if self.eq.auto_makeup else 0.0
        arr[MASTER_IDX["BUS_COMP_AUTO_MAKEUP"]] = 1.0 if self.bus_comp.auto_makeup else 0.0
        arr[MASTER_IDX["MB_AUTO_MAKEUP"]] = 1.0 if self.mb_auto_makeup else 0.0
        return arr


def compute_track_dsp_hash(track_dsp: Dict[str, TrackDspSettings]) -> str:
    """Compute a deterministic SHA-256 digest of canonical track_dsp settings.
    Omits insert_order when equal to the canonical default to preserve legacy cache hits.
    """
    payload: Dict[str, Any] = {}
    for k in sorted(track_dsp.keys()):
        dumped = track_dsp[k].model_dump(mode="json")
        if dumped.get("insert_order") == DEFAULT_TRACK_INSERT_ORDER:
            dumped.pop("insert_order", None)
        payload[k] = dumped
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
