from __future__ import annotations

import uuid
from typing import Dict, List, Optional, Tuple

import librosa
import numpy as np
from scipy.ndimage import gaussian_filter1d

from .audio_io import to_mono
from .models import CueCategory, CueEvent, RegenciaSettings, TempoRegion
from .stems_catalog import CANONICAL_STEMS, SIMPLE_MUSIC_ID
from .tempo_quantizer import bar_beat_to_quant_time

INSTRUMENT_PT = {
    "drums": "bateria",
    "bass": "baixo",
    "guitar": "guitarra",
    "piano": "teclado",
    "vocals": "voz",
    "other": "outros instrumentos",
}

SOLO_PT = {
    "guitar": "Solo de guitarra",
    "piano": "Solo de teclado",
    "bass": "Solo de baixo",
    "drums": "Solo de bateria",
    "other": "Solo instrumental",
}

PHRASE_PT = {
    "guitar": "Frase de guitarra",
    "piano": "Frase de teclado",
    "other": "Frase de instrumentos",
}


def _bar_rms_db(mono: np.ndarray, bar_samples: List[Tuple[int, int]]) -> np.ndarray:
    vals = []
    for s0, s1 in bar_samples:
        seg = mono[s0:s1]
        if len(seg) == 0:
            vals.append(-90.0)
        else:
            rms = float(np.sqrt(np.mean(seg * seg)) + 1e-9)
            vals.append(20.0 * np.log10(rms))
    return np.array(vals, dtype=np.float32)


def _bar_feature_vectors(full_mono: np.ndarray, sr: int, bar_samples: List[Tuple[int, int]]) -> np.ndarray:
    """Compute per-bar harmonic (chroma) + timbral (MFCC) + RMS feature vector for section clustering."""
    feats = []
    for s0, s1 in bar_samples:
        seg = full_mono[s0:s1]
        if len(seg) < 1024:
            feats.append(np.zeros(21, dtype=np.float32))
            continue
        chroma = librosa.feature.chroma_stft(y=seg, sr=sr, n_fft=2048, hop_length=512).mean(axis=1)
        mfcc = librosa.feature.mfcc(y=seg, sr=sr, n_mfcc=8).mean(axis=1)
        rms = float(np.sqrt(np.mean(seg * seg)) + 1e-9)
        rms_db = np.clip((20.0 * np.log10(rms) + 60.0) / 60.0, 0.0, 1.0)
        vec = np.concatenate([
            chroma / (np.linalg.norm(chroma) + 1e-6),
            mfcc / (np.linalg.norm(mfcc) + 1e-6),
            [rms_db],
        ])
        feats.append(vec.astype(np.float32))
    return np.vstack(feats) if feats else np.zeros((1, 21), dtype=np.float32)


def _compute_cue_times(
    cue: CueEvent,
    regions: List[TempoRegion],
    count_in_duration_sec: float,
) -> CueEvent:
    """Populate time_quant and speak_time_quant from event_bar, event_beat, and lead_beats (zero-less, unclamped)."""
    if not regions:
        return cue
    t_event = bar_beat_to_quant_time(
        cue.event_bar,
        cue.event_beat,
        regions,
        count_in_duration_sec,
        clamp_zero=False,
    )
    # Find active region BPM at event bar (extrapolating regions[0] for negative bars, regions[-1] after end)
    reg = regions[0] if cue.event_bar < regions[0].start_bar else regions[-1]
    for r in regions:
        if r.start_bar <= cue.event_bar < r.end_bar:
            reg = r
            break
    bpm = reg.target_bpm
    if getattr(cue, "cue_kind", "spoken") == "count_in":
        cue.time_quant = round(t_event, 4)
        cue.speak_time_quant = round(t_event, 4)
    else:
        lead_sec = cue.lead_beats * (60.0 / max(30.0, bpm))
        cue.time_quant = round(t_event, 4)
        cue.speak_time_quant = round(t_event - lead_sec, 4)
    return cue


def recompute_all_cue_times(
    cues: List[CueEvent],
    regions: List[TempoRegion],
    count_in_duration_sec: float,
) -> List[CueEvent]:
    """Recompute timestamps of all cues after tempo region edits or count-in changes."""
    updated = [_compute_cue_times(c, regions, count_in_duration_sec) for c in cues]
    updated.sort(key=lambda c: (c.event_bar, c.event_beat, c.speak_time_quant))
    return updated


def _detect_structural_sections(
    total_bars: int,
    bar_feats: np.ndarray,
    total_db: np.ndarray,
    vocals_db: np.ndarray,
    drums_db: np.ndarray,
    regions: List[TempoRegion],
) -> List[Tuple[int, int, str, str]]:
    """
    Detect structural boundaries (aligned to 4-bar phrases & tempo region boundaries)
    and label them musically: Intro, Parte A, Parte B, Refrão, Parte C, Final.
    Returns list of (start_bar_1idx, end_bar_1idx_excl, label, section_type).
    """
    if total_bars <= 4:
        return [(1, total_bars + 1, "Intro", "intro")]

    # Compute bar-to-bar novelty from cosine distance + energy jump
    novelty = np.zeros(total_bars, dtype=np.float32)
    for b in range(1, total_bars):
        # Compare 2-bar lookback vs 2-bar lookahead
        prev_v = bar_feats[max(0, b - 2) : b].mean(axis=0)
        next_v = bar_feats[b : min(total_bars, b + 2)].mean(axis=0)
        cos_sim = float(np.dot(prev_v, next_v) / (np.linalg.norm(prev_v) * np.linalg.norm(next_v) + 1e-6))
        e_jump = abs(float(total_db[b] - total_db[b - 1])) / 15.0
        v_jump = abs(float(vocals_db[b] - vocals_db[b - 1])) / 18.0
        novelty[b] = (1.0 - cos_sim) * 1.4 + e_jump * 0.6 + v_jump * 0.5

    # Always include tempo-region boundaries as hard structural boundaries
    boundaries = {1, total_bars + 1}
    for reg in regions:
        if 1 < reg.start_bar <= total_bars:
            boundaries.add(reg.start_bar)

    # Pick strong phrase-aligned boundaries (multiples of 4 bars, or strong novelty spikes >= 4 bars apart)
    min_section_bars = 4 if total_bars >= 16 else 2
    candidate_bars = list(range(1 + min_section_bars, total_bars - min_section_bars + 2))
    # Prioritize 4-bar phrase boundaries slightly
    scored = []
    for b in candidate_bars:
        phrase_bonus = 0.25 if ((b - 1) % 4 == 0) else 0.0
        scored.append((float(novelty[b - 1]) + phrase_bonus, b))
    scored.sort(reverse=True)

    # Target ~1 section every 6-8 bars (capped nicely so it's readable & musical)
    target_sections = max(3, min(10, int(round(total_bars / 6.0))))
    median_nov = float(np.median(novelty)) if len(novelty) else 0.2
    for score, b in scored:
        if len(boundaries) - 1 >= target_sections:
            break
        if score < max(0.35, median_nov * 1.15):
            continue
        if all(abs(b - existing) >= min_section_bars for existing in boundaries):
            boundaries.add(b)

    sorted_bounds = sorted(boundaries)
    raw_secs: List[Tuple[int, int]] = list(zip(sorted_bounds[:-1], sorted_bounds[1:]))

    # Compute per-section summary features (energy, vocal presence, drums presence, mean chroma)
    sec_stats = []
    for b0, b1 in raw_secs:
        i0, i1 = b0 - 1, min(total_bars, b1 - 1)
        e_mean = float(np.mean(total_db[i0:i1]))
        v_mean = float(np.mean(vocals_db[i0:i1]))
        d_mean = float(np.mean(drums_db[i0:i1]))
        f_mean = bar_feats[i0:i1].mean(axis=0)
        sec_stats.append({
            "b0": b0,
            "b1": b1,
            "energy": e_mean,
            "vocals": v_mean,
            "drums": d_mean,
            "feat": f_mean,
        })

    # Identify highest-energy vocal sections as Refrão, early low-vocal as Intro, last fading/closing as Final
    voc_thresh = float(np.percentile(vocals_db, 40)) if len(vocals_db) else -30.0
    energies = [s["energy"] for s in sec_stats]
    max_energy = max(energies) if energies else -12.0

    # Find best Refrão prototype: highest energy section (preferring vocal active, not the very first short intro)
    refrao_idx = -1
    best_refrao_score = -1e9
    for idx, st in enumerate(sec_stats):
        if idx == 0 and len(sec_stats) >= 3 and st["vocals"] < voc_thresh:
            continue
        score = st["energy"] + (3.0 if st["vocals"] >= voc_thresh else -2.0)
        if score > best_refrao_score:
            best_refrao_score = score
            refrao_idx = idx

    refrao_feat = sec_stats[refrao_idx]["feat"] if refrao_idx >= 0 else None

    labeled: List[Tuple[int, int, str, str]] = []
    part_letters = ["Parte A", "Parte B", "Parte C"]
    assigned_parts: List[Tuple[np.ndarray, str]] = []
    next_part_idx = 0

    for idx, st in enumerate(sec_stats):
        b0, b1 = st["b0"], st["b1"]

        # 1) First section -> Intro (if shorter or instrumental or lower energy than peak)
        if idx == 0 and len(sec_stats) >= 2 and (st["vocals"] < voc_thresh + 2.0 or st["energy"] < max_energy - 2.5 or (b1 - b0) <= 6):
            labeled.append((b0, b1, "Intro", "intro"))
            continue

        # 2) Last section -> Final (if energy drops or short tail)
        if idx == len(sec_stats) - 1 and len(sec_stats) >= 4 and (st["energy"] < max_energy - 2.0 or (b1 - b0) <= 4):
            labeled.append((b0, b1, "Final", "final"))
            continue

        # 3) Check similarity to Refrão prototype (separate chroma vs MFCC+RMS, never two consecutive Refrão)
        prev_label = labeled[-1][2] if labeled else None
        if refrao_feat is not None and prev_label != "Refrão":
            c_a, c_b = st["feat"][:12], refrao_feat[:12]
            m_a, m_b = st["feat"][12:], refrao_feat[12:]
            sim_chroma = float(np.dot(c_a, c_b) / (np.linalg.norm(c_a) * np.linalg.norm(c_b) + 1e-6))
            sim_timbre = float(np.dot(m_a, m_b) / (np.linalg.norm(m_a) * np.linalg.norm(m_b) + 1e-6))
            sim_ref = 0.6 * sim_chroma + 0.4 * sim_timbre
            if idx == refrao_idx or (sim_ref > 0.92 and st["energy"] >= max_energy - 2.0 and st["vocals"] >= voc_thresh):
                labeled.append((b0, b1, "Refrão", "refrao"))
                continue

        # 4) Match existing Parte A / B / C or allocate next letter
        matched_label = None
        for proto_feat, proto_label in assigned_parts:
            c_a, c_b = st["feat"][:12], proto_feat[:12]
            m_a, m_b = st["feat"][12:], proto_feat[12:]
            sim_chroma = float(np.dot(c_a, c_b) / (np.linalg.norm(c_a) * np.linalg.norm(c_b) + 1e-6))
            sim_timbre = float(np.dot(m_a, m_b) / (np.linalg.norm(m_a) * np.linalg.norm(m_b) + 1e-6))
            sim = 0.6 * sim_chroma + 0.4 * sim_timbre
            if sim > 0.93 and proto_label != prev_label:
                matched_label = proto_label
                break

        if matched_label is None:
            # Prefer a letter different from the immediately preceding label
            label = part_letters[min(next_part_idx, len(part_letters) - 1)]
            if label == prev_label:
                for alt in part_letters:
                    if alt != prev_label:
                        label = alt
                        break
            else:
                next_part_idx += 1
            assigned_parts.append((st["feat"], label))
        else:
            label = matched_label

        sec_type = label.lower().replace(" ", "_")
        labeled.append((b0, b1, label, sec_type))

    # Merge adjacent non-Intro/non-Final sections that somehow ended up with the exact same label
    cleaned: List[Tuple[int, int, str, str]] = []
    for item in labeled:
        if cleaned and cleaned[-1][2] == item[2] and item[2] not in ("Intro", "Final"):
            prev = cleaned[-1]
            cleaned[-1] = (prev[0], item[1], prev[2], prev[3])
        else:
            cleaned.append(item)

    return cleaned


def analyze_structure_and_cues(
    quantized_stems: Dict[str, np.ndarray],
    regions: List[TempoRegion],
    bar_start_times_quant: List[float],
    count_in_duration_sec: float,
    total_duration_quant: float,
    sr: int,
    regencia_settings: RegenciaSettings,
) -> List[CueEvent]:
    """
    Analyze the quantized 6-stem multitrack to generate rich Portuguese MD Regência cues:
    - Contagem inicial (Count-in)
    - Estrutura: Intro, Parte A, Parte B, Parte C, Refrão, Final
    - Mudanças de andamento entre regiões
    - Entradas de instrumentos (Bateria, Baixo, Guitarra, Teclado, Banda) e Voz
    - Solos (Guitarra, Teclado, Baixo, Bateria, Instrumental)
    - Viradas de bateria (Fills)
    - Frases de instrumentos (Riffs / Convenções)
    - Pausas / Breaks e retorno da banda
    """
    total_bars = len(bar_start_times_quant)
    if total_bars == 0:
        return []

    # Filter strictly to musical tracks (never include regencia_original in analysis)
    musical_stems = {
        k: v for k, v in quantized_stems.items()
        if k in CANONICAL_STEMS or k == SIMPLE_MUSIC_ID
    }
    if not musical_stems:
        return []

    single_unseparated = (
        SIMPLE_MUSIC_ID in musical_stems
        and not any(k in musical_stems for k in CANONICAL_STEMS)
    )

    # Build exact sample ranges for every quantized bar
    bar_samples: List[Tuple[int, int]] = []
    total_samples = max(st.shape[1] for st in musical_stems.values())
    for b in range(total_bars):
        s0 = int(round(bar_start_times_quant[b] * sr))
        if b + 1 < total_bars:
            s1 = int(round(bar_start_times_quant[b + 1] * sr))
        else:
            s1 = min(total_samples, int(round(total_duration_quant * sr)))
        bar_samples.append((max(0, s0), max(s0 + 1, min(total_samples, s1))))

    # Mono mixes per stem + full quantized mix
    stem_monos = {k: to_mono(v) for k, v in musical_stems.items()}
    if single_unseparated:
        full_mono = stem_monos[SIMPLE_MUSIC_ID]
        # Lightweight HPSS proxy for structural section novelty without claiming single-instrument cues
        ds_step = 2 if sr >= 32000 else 1
        y_ds = full_mono[::ds_step]
        try:
            harm_ds, perc_ds = librosa.effects.hpss(y_ds, margin=1.5)
            # Expand back to sample indices roughly for per-bar RMS proxies
            harm_proxy = np.repeat(harm_ds, ds_step)[: len(full_mono)]
            perc_proxy = np.repeat(perc_ds, ds_step)[: len(full_mono)]
        except Exception:
            harm_proxy = full_mono
            perc_proxy = full_mono
        stem_db: Dict[str, np.ndarray] = {
            SIMPLE_MUSIC_ID: _bar_rms_db(full_mono, bar_samples),
        }
        vocals_proxy_db = _bar_rms_db(harm_proxy, bar_samples)
        drums_proxy_db = _bar_rms_db(perc_proxy, bar_samples)
        total_db = stem_db[SIMPLE_MUSIC_ID]
    else:
        full_mono = sum(stem_monos.values()) / max(1.0, np.sqrt(len(stem_monos)))
        stem_db = {k: _bar_rms_db(m, bar_samples) for k, m in stem_monos.items()}
        total_db = _bar_rms_db(full_mono, bar_samples)
        vocals_proxy_db = stem_db.get("vocals", np.full(total_bars, -60.0))
        drums_proxy_db = stem_db.get("drums", np.full(total_bars, -60.0))

    # Determine per-stem activity boolean per bar
    stem_active: Dict[str, np.ndarray] = {}
    for k, db_arr in stem_db.items():
        if len(db_arr) == 0:
            stem_active[k] = np.zeros(0, dtype=bool)
            continue
        p85 = float(np.percentile(db_arr, 85))
        thresh = max(-40.0, p85 - 15.0)
        stem_active[k] = db_arr >= thresh

    cues: List[CueEvent] = []

    def add_cue(
        text: str,
        display_label: str,
        category: CueCategory,
        bar: int,
        beat: float = 1.0,
        lead_beats: float = 2.0,
        confidence: float = 0.85,
        instrument: Optional[str] = None,
    ) -> None:
        if bar < 1 or bar > total_bars:
            return
        cue = CueEvent(
            id=f"cue_{uuid.uuid4().hex[:8]}",
            text=text,
            display_label=display_label,
            category=category,
            event_bar=bar,
            event_beat=beat,
            lead_beats=lead_beats,
            enabled=True,
            auto_detected=True,
            confidence=round(confidence, 2),
            instrument=instrument,
        )
        cues.append(_compute_cue_times(cue, regions, count_in_duration_sec))

    # 1) Structural Sections (Intro, Parte A, B, C, Refrão, Final)
    bar_feats = _bar_feature_vectors(full_mono, sr, bar_samples)
    sections = _detect_structural_sections(
        total_bars=total_bars,
        bar_feats=bar_feats,
        total_db=total_db,
        vocals_db=vocals_proxy_db,
        drums_db=drums_proxy_db,
        regions=regions,
    )

    # Single-tempo songs display "-" as the region name; multi-region songs use section labels
    if len(regions) == 1:
        regions[0].name = "-"
    else:
        for reg in regions:
            matching = [lbl for (b0, b1, lbl, _) in sections if b0 == reg.start_bar]
            if matching:
                reg.name = matching[0]
            else:
                overlapping = [lbl for (b0, b1, lbl, _) in sections if b0 <= reg.start_bar < b1]
                if overlapping:
                    reg.name = overlapping[0]

    if regencia_settings.include_structure:
        for b0, b1, label, sec_type in sections:
            lead = 2.0 if b0 > 1 else 2.0
            add_cue(
                text=label,
                display_label=label,
                category=CueCategory.STRUCTURE,
                bar=b0,
                beat=1.0,
                lead_beats=lead,
                confidence=0.90,
            )

    # 2) Tempo Change Announcements between regions
    if regencia_settings.include_tempo_changes and len(regions) > 1:
        for prev_r, cur_r in zip(regions[:-1], regions[1:]):
            diff = cur_r.target_bpm - prev_r.target_bpm
            if abs(diff) >= 3.0:
                if diff > 0:
                    txt = f"Sobe andamento, {int(round(cur_r.target_bpm))}"
                    lbl = f"Andamento ↑ {int(round(cur_r.target_bpm))}"
                else:
                    txt = f"Segura o andamento, {int(round(cur_r.target_bpm))}"
                    lbl = f"Andamento ↓ {int(round(cur_r.target_bpm))}"
                add_cue(
                    text=txt,
                    display_label=lbl,
                    category=CueCategory.TEMPO,
                    bar=cur_r.start_bar,
                    beat=1.0,
                    lead_beats=3.5,
                    confidence=0.95,
                )

    # 3) Instrument & Vocal Entrances (skipped on unseparated single-track VS)
    band_entrance_bars = set()
    if regencia_settings.include_entrances and not single_unseparated:
        band_keys = ["drums", "bass", "guitar", "piano"]
        last_entrance_bar: Dict[str, int] = {}
        for b in range(1, total_bars):  # 0-indexed bar index (bar b+1 in 1-indexed)
            entering_band = []
            for k in band_keys:
                act = stem_active.get(k)
                db_arr = stem_db.get(k)
                if act is None or db_arr is None:
                    continue
                if b - last_entrance_bar.get(k, -100) < 8:
                    continue
                # Transition from inactive for >= 3 consecutive bars (or start of song) with clear dB jump
                quiet_lookback = min(3, b)
                was_quiet = quiet_lookback > 0 and all(not act[b - j] for j in range(1, quiet_lookback + 1))
                db_jump = float(db_arr[b] - db_arr[b - 1])
                if act[b] and was_quiet and db_jump >= 7.0:
                    entering_band.append(k)

            if len(entering_band) >= 3 or ("drums" in entering_band and "bass" in entering_band):
                band_entrance_bars.add(b + 1)
                for k in entering_band:
                    last_entrance_bar[k] = b
                add_cue(
                    text="Entra banda",
                    display_label="Entra banda",
                    category=CueCategory.ENTRANCE,
                    bar=b + 1,
                    beat=1.0,
                    lead_beats=2.0,
                    confidence=0.92,
                    instrument="banda",
                )
            else:
                for k in entering_band[:2]:
                    last_entrance_bar[k] = b
                    pt_name = INSTRUMENT_PT[k]
                    add_cue(
                        text=f"Entra {pt_name}",
                        display_label=f"Entra {pt_name}",
                        category=CueCategory.ENTRANCE,
                        bar=b + 1,
                        beat=1.0,
                        lead_beats=2.0,
                        confidence=0.86,
                        instrument=k,
                    )

            # Vocal entrance after >= 3 bars of silence (at least 8 bars since previous vocal entrance)
            v_act = stem_active.get("vocals")
            v_db = stem_db.get("vocals")
            if v_act is not None and v_db is not None and (b - last_entrance_bar.get("vocals", -100) >= 8):
                quiet_v = min(3, b)
                v_was_quiet = quiet_v > 0 and all(not v_act[b - j] for j in range(1, quiet_v + 1))
                if v_act[b] and v_was_quiet and (v_db[b] - v_db[b - 1] >= 6.0):
                    last_entrance_bar["vocals"] = b
                    add_cue(
                        text="Entra voz",
                        display_label="Entra voz",
                        category=CueCategory.ENTRANCE,
                        bar=b + 1,
                        beat=1.0,
                        lead_beats=1.5,
                        confidence=0.88,
                        instrument="vocals",
                    )

    # 4) Instrumental Solos (Vocals absent + one lead instrument dominant for >= 2 bars)
    if regencia_settings.include_solos and not single_unseparated:
        lead_candidates = ["guitar", "piano", "other", "bass"]
        v_act = stem_active.get("vocals", np.zeros(total_bars, dtype=bool))
        b = 0
        while b < total_bars - 1:
            if (b + 1) in band_entrance_bars:
                b += 1
                continue
            if not v_act[b]:
                # Find if one lead stem clearly spikes above its song median
                best_inst = None
                best_prominence = 0.0
                for k in lead_candidates:
                    db_arr = stem_db.get(k)
                    if db_arr is None or len(db_arr) < 4:
                        continue
                    med = float(np.median(db_arr))
                    prom = float(db_arr[b] - med)
                    if db_arr[b] > -24.0 and prom > 3.5 and prom > best_prominence:
                        best_prominence = prom
                        best_inst = k
                if best_inst is not None:
                    # Check sustained for >= 2 bars with vocals off
                    run = 1
                    while (
                        b + run < total_bars
                        and not v_act[b + run]
                        and stem_db[best_inst][b + run] > float(np.median(stem_db[best_inst])) + 2.0
                    ):
                        run += 1
                    if run >= 2 and b >= 2:  # Avoid mislabeling the very first intro bar as a solo
                        label = SOLO_PT.get(best_inst, "Solo instrumental")
                        add_cue(
                            text=label,
                            display_label=label,
                            category=CueCategory.SOLO,
                            bar=b + 1,
                            beat=1.0,
                            lead_beats=2.0,
                            confidence=0.84,
                            instrument=best_inst,
                        )
                        b += run + 1
                        continue
            b += 1

    # 5) Drum Fills ("Virada") — transient burst on last 1-2 beats of a bar
    if regencia_settings.include_fills and not single_unseparated and "drums" in stem_monos:
        drums_mono = stem_monos["drums"]
        d_act = stem_active["drums"]
        hop = 256
        drums_oenv = librosa.onset.onset_strength(y=drums_mono, sr=sr, hop_length=hop)
        section_starts = {b0 for (b0, _, _, _) in sections}

        fill_bars_used = set()
        for b in range(1, total_bars - 1):
            if not d_act[b]:
                continue
            s0, s1 = bar_samples[b]
            mid_s = s0 + (s1 - s0) // 2
            f0 = int(s0 / hop)
            fmid = int(mid_s / hop)
            f1 = min(len(drums_oenv), int(s1 / hop))
            if fmid <= f0 + 2 or f1 <= fmid + 2:
                continue
            first_half = float(np.mean(drums_oenv[f0:fmid])) + 1e-6
            second_half = float(np.mean(drums_oenv[fmid:f1]))
            peak_second = float(np.max(drums_oenv[fmid:f1]))
            ratio = second_half / first_half

            is_phrase_end = ((b + 1) % 4 == 0) or ((b + 2) in section_starts)
            thresh = 1.32 if is_phrase_end else 1.65
            if ratio >= thresh and peak_second > float(np.percentile(drums_oenv, 75)):
                if (b - 1) not in fill_bars_used and (b - 2) not in fill_bars_used:
                    fill_bars_used.add(b)
                    add_cue(
                        text="Virada",
                        display_label="Virada",
                        category=CueCategory.FILL,
                        bar=b + 1,
                        beat=3.0,
                        lead_beats=2.0,
                        confidence=min(0.95, 0.72 + (ratio - 1.2) * 0.25),
                        instrument="drums",
                    )

    # 6) Instrument Phrases / Conventions ("Frase de guitarra", "Frase de teclado", etc.)
    if regencia_settings.include_phrases and not single_unseparated:
        v_act = stem_active.get("vocals", np.zeros(total_bars, dtype=bool))
        for k in ["guitar", "piano", "other"]:
            mono = stem_monos.get(k)
            db_arr = stem_db.get(k)
            if mono is None or db_arr is None or len(db_arr) < 4:
                continue
            hop = 512
            oenv = librosa.onset.onset_strength(y=mono, sr=sr, hop_length=hop)
            bar_flux = []
            for s0, s1 in bar_samples:
                f0, f1 = int(s0 / hop), min(len(oenv), int(s1 / hop))
                bar_flux.append(float(np.mean(oenv[f0:f1])) if f1 > f0 else 0.0)
            bar_flux_arr = np.array(bar_flux)
            med_flux = float(np.median(bar_flux_arr)) + 1e-6
            last_phrase_bar = -10
            for b in range(1, total_bars - 1):
                if b - last_phrase_bar < 4:
                    continue
                # Look for brief 1-bar melodic motif burst (not already a multi-bar solo)
                already_solo = any(
                    c.category == CueCategory.SOLO and abs(c.event_bar - (b + 1)) <= 2
                    for c in cues
                )
                if already_solo:
                    continue
                if bar_flux_arr[b] > med_flux * 1.65 and db_arr[b] > -26.0 and not v_act[b]:
                    last_phrase_bar = b
                    label = PHRASE_PT[k]
                    add_cue(
                        text=label,
                        display_label=label,
                        category=CueCategory.PHRASE,
                        bar=b + 1,
                        beat=1.0,
                        lead_beats=2.0,
                        confidence=0.78,
                        instrument=k,
                    )

    # 7) Breaks / Pauses ("Pausa" & "Volta banda") — sudden drop in drums + total energy
    if regencia_settings.include_breaks and total_bars >= 4:
        beat_rms_list = []
        beat_positions = []  # (bar_1idx, beat_1idx)
        for reg in regions:
            beat_dur = 60.0 / max(30.0, reg.target_bpm)
            for bar in range(reg.start_bar, reg.end_bar):
                for beat in range(1, reg.time_signature_num + 1):
                    t0 = bar_beat_to_quant_time(bar, float(beat), regions, count_in_duration_sec)
                    s0 = int(round(t0 * sr))
                    s1 = min(len(full_mono), int(round((t0 + beat_dur) * sr)))
                    seg = full_mono[s0:s1]
                    rms = float(np.sqrt(np.mean(seg * seg)) + 1e-9) if len(seg) else 1e-9
                    beat_rms_list.append(20.0 * np.log10(rms))
                    beat_positions.append((bar, beat))

        beat_db = np.array(beat_rms_list, dtype=np.float32)
        if len(beat_db) >= 12:
            active_level = float(np.percentile(beat_db, 75))
            drop_thresh = active_level - 13.0
            i = 4
            while i < len(beat_db) - 4:
                # Must be preceded by active groove and suddenly drop for 1..6 beats, then return
                prev_active = float(np.mean(beat_db[i - 4 : i])) >= active_level - 5.5
                if prev_active and beat_db[i] <= drop_thresh:
                    run = 1
                    while i + run < len(beat_db) and beat_db[i + run] <= drop_thresh + 2.0 and run <= 8:
                        run += 1
                    # Verify music actually returns after the pause (not song fade-out!)
                    returns = (i + run + 2 < len(beat_db)) and (
                        float(np.mean(beat_db[i + run : i + run + 2])) >= active_level - 6.0
                    )
                    if 1 <= run <= 6 and returns:
                        p_bar, p_beat = beat_positions[i]
                        add_cue(
                            text="Pausa",
                            display_label="Pausa / Break",
                            category=CueCategory.BREAK,
                            bar=p_bar,
                            beat=float(p_beat),
                            lead_beats=2.0,
                            confidence=0.91,
                        )
                        r_bar, r_beat = beat_positions[i + run]
                        if run >= 2:
                            add_cue(
                                text="Volta banda",
                                display_label="Volta banda",
                                category=CueCategory.BREAK,
                                bar=r_bar,
                                beat=float(r_beat),
                                lead_beats=min(2.0, float(run)),
                                confidence=0.87,
                            )
                        i += run + 4
                        continue
                i += 1

    # Deduplicate cues that land on the exact same bar & beat with identical category
    deduped: List[CueEvent] = []
    seen = set()
    cues.sort(key=lambda c: (c.event_bar, c.event_beat, c.category.value))
    for c in cues:
        key = (c.event_bar, round(c.event_beat, 1), c.display_label)
        if key not in seen:
            seen.add(key)
            deduped.append(c)

    return deduped
