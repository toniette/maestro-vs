# MaestroVS — Competitive Benchmark Report & Gap Triage

* **Author:** Elephant Council Adjudicator
* **Status:** Approved by EGM Council
* **Date:** 2026-12-28
* **Scope:** 7 live-VS market/competitor segments + Brazil/LATAM stage workflows + Chromium/Electron runtime constraints + read-only MaestroVS codebase verification.
* **Companion Specs:** Wave 1 (`docs/designs/draggable_count_in_and_regencia_variations.md`) · Waves 2–4 (`docs/designs/competitive_evolution_spec.md`).

> **Note on competitor pricing:** Dollar figures below are indicative market ranges based on public tier positioning as of 2026-12-28; no live vendor pricing URLs were fetched in this offline read-only audit. Verify current vendor pages before external publication.

---

## 1. Executive Summary

The live multitrack VS playback market splits into four archetypes—none of which simultaneously combines local-first cross-platform desktop execution, local stem separation from any song, editable PT-BR spoken cues (`Regência`), and hands-free stage performance without subscriptions or Apple platform lock-in:

1. **Apple-Locked Worship/Stage Players (`MultiTracks Playback 8.7.2`, `Loop Community Prime`, `Stage Traxx 3`, `ShowOne`)**: Strong live section control (quantized jumps, `∞` loops/vamps, dynamic guide re-cueing, ambient pad beds, MIDI Learn, and inter-song transitions/AutoLink/Trigger). All four lack native Windows/Linux multitrack apps (even `BandHelper` limits 8-track stems to iOS/macOS), gate features behind subscriptions or IAPs (`Playback` ~\$9.99–\$29.99/mo, `Prime Pro` ~\$9–\$18/mo indicative), rely on cloud/App Store lifecycles, and lack automatic cross-song LUFS normalization (`Stage Traxx 3` reads pre-tagged `ReplayGain` only).
2. **Pro DAW Live Rigs (`Ableton Live + AbleSet 3`, `Studio One Show Page`, `Apple MainStage`)**: Strong hardware redundancy (`AbleNet`, `PlayAudio12`, `DirectOut`), MIDI/OSC automation (`AbleSet` port `39051`, `/setlist/go`, `+LOOPGUIDE`), and dedicated full-screen performer views (`Perform View`, `Cmd+4`, `Canvas`). Trade-offs: steep setup overhead, single-point DAW crash/autosave exposure, no built-in one-button Panic stem fade-out (requires OSC scripts), no real-time audio stem key transposition on `Show Page` or `MainStage Playback`, and no automatic cross-setlist LUFS leveling.
3. **AI Stem Separation & Practice Tools (`Moises`, `LALAL.AI`, `UVR5/UVR6`)**: `UVR` sets an open-source local SDR baseline (`BS-RoFormer` / `Mel-Band Roformer` / `Demucs v4`) without a musical timeline or stage player. `Moises` couples chord lanes, pitch shift, smart click, and section loops, but requires cloud processing/subscriptions and can drift on live/rubato tracks. `LALAL.AI` supports 10-stem extraction, lead/backing vocal split, and de-reverb, but lacks metronome, timeline, and stage playback.
4. **Brazil & LATAM Stage Reality (`Worship`, `Sertanejo`, `Baile`, `Pagode`, `Forró/Pisadinha`)**: Bands rely on PT-BR `Regência` cues (*Breque, Corte, Virada, Só voz, Sobe, Desce, Espontâneo, Segura, Emenda*), flexible count-ins (1-bar, 2-bar spaced, `6/8`, mid-song re-entry), `Palco E/D` split output on 2-channel interfaces (`UMC202HD`, `Scarlett 2i2`) alongside `4+` output rigs (`UMC404HD`, `XR18`, `X32`), pre-show key shifts (`± semitones` on harmonic stems only, keeping drums/click/guia fixed), consistent FOH loudness (`-14` to `-10 LUFS` across mixed VS packs), spontaneous setlist reordering, and smooth emergency fade-outs when a vocalist jumps sections.

**Where MaestroVS Already Leads**: Cross-platform desktop (`package.json` `"electron": "^33.2.0"`, locked snapshot `33.4.11` / Chromium 130 on Windows, macOS, Linux), zero-subscription local-first WAV workflow, 6-stem `bs_roformer_cascade` separation, `bypass_identity` tempo mode + `RubberBand R3` (`3.3.0`, verified `2026-12-28` via `rubberband --version`) multi-region quantization, sample-parity WAV export, PT-BR `Regência` synthesis with offline `espeak-ng` fallback, and `ShowPlan` setlists (`default_mix` + per-song sparse `mix_overrides`).

**Core Strategic Gap**: MaestroVS is a capable studio VS preparation tool with an early setlist wrapper—it is not yet stage-safe or stage-elastic. Wave 1 (`docs/designs/draggable_count_in_and_regencia_variations.md`) fixes count-in authoring and two-pass regência scheduling; Waves 2–4 (`docs/designs/competitive_evolution_spec.md`) close the highest-priority security, stage-safety, loudness, transposition, MIDI, routing, and portability gaps without native C++ rebuilds or paid APIs.

---

## 2. Feature Comparison Matrix

Legend: **Yes** = native/full · **Partial** = limited/workaround/pre-rendered · **Paid** = subscription/IAP/Pro tier · **No** = absent.

| Feature / Dimension | MultiTracks Playback (8.7.2) | Loop Comm. Prime | Ableton + AbleSet 3 | Studio One Show Page | Apple MainStage | Stage Traxx 3 | ShowOne | BandHelper | Moises | LALAL.AI | UVR5 / UVR6 | **MaestroVS (Current)** |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **OS / Platform** | iOS, iPadOS, macOS | iOS, iPadOS, macOS | Win, macOS | Win, macOS | macOS only | iOS, iPadOS, macOS | iOS only | iOS/macOS (multi-trk), And/Web | iOS, And, Win, macOS, Web | Web, Win, macOS, Mob | Win, macOS, Linux | **Win, macOS, Linux** |
| **Pricing Model (Indicative)** | Sub (\$10–\$30/mo) | Free / Sub (\$9–\$18/mo) | DAW + \$129–\$269 | DAW bundled | ~\$30 one-time | One-time (IAP/ST4) | Free + IAPs | Sub (cloud) | Free / Sub | Paid minutes / Pro | Free OSS | **Free / Local-first** |
| **Multitrack / Stems** | 16 SmartRouting buses | Multi-stem | Unlimited | Backing Track Players | Grouped `Playback` | 8 trks (ST4: 32) | Stereo + click | Up to 8 (Apple) | 4–5+ stems | Up to 10 stems | 4–6+ stems | **6 stems (`bs_roformer`) + simple VS + 2 guides** |
| **AI Separation (Any Song)** | No (catalog) | No (catalog) | No | No | No | No | No | No | Yes (cloud) | Yes (cloud/Lyra) | Yes (local) | **Yes (local cascade)** |
| **Tempo Map & Click** | Fixed + dynamic click | Dynamic click | Full DAW map | Song-imported | Flex sync | Indep. clock (ST4) | Internal synced | Manual | Auto (rubato drift) | Finder only | No | **Multi-region BPM + `bypass_identity` / R3** |
| **Spoken Guide / PT-BR Cues** | Dynamic (PT/ES/EN) | Dynamic + MD (Paid) | `+GUIDE`/`+LOOPGUIDE` | No | No | No | Count-off only | No | No | No | No | **Yes (PT-BR TTS + offline `espeak-ng`, static)** |
| **Draggable Count-In Blocks** | Count-off section | Fixed count-in | Pre-roll / Clips | No | No | No | Per-track count-off | No | 1–2 bar toggle | No | No | **No (implicit `include_count_in`; Wave 1)** |
| **Quantized Section Jump** | Yes (bar/section) | Yes (bar/section) | Yes (5 modes) | Arranger actions | `Snap To` marker | Yes (~0.5 s lookahead) | No | No | No (seek only) | No | No | **No (Studio loop only; Wave 3)** |
| **Live Section Loop / Vamp** | Single + `∞` | Count + `∞` | `+LOOP` / `+LOOPFULL` | `Loop` / `Skip` | Cycle toggle | Region loop | Rehearsal only | Rehearsal only | Practice loop | No | No | **No (hidden in Show; rAF jitter; Wave 3)** |
| **Audio Key / Pitch Transpose** | Pre-play ±12 st | Real-time st | DAW warp/pitch | Song Page only | MIDI only (no audio) | No | Per-track real-time | Rehearsal only | Real-time st | No | Offline | **No (`ShowSongItem.key` text-only; Wave 3)** |
| **Cross-Song LUFS Leveling** | No | No | No | Project Page only | No (Gain plug-in) | `ReplayGain` tags | No | No | No | No | No | **No (peak ceiling only; Wave 2)** |
| **Transitions / Auto-Advance** | 5 modes (AutoLink/Xfade) | 5 Flow + Trigger | `STOP`/`AUTOSTOP`/`+JUMP` | Follow actions | Patch spillover | Autoplay + Xfade | Play Through | Action + Xfade | No | No | No | **No (stops & arms only; Wave 2)** |
| **Stage Safety Lock** | Partial | No (OS Guided) | Safe Mode | Perform View | Perform View | 0.3s hold + Seek lock | Auto-sleep off | Layout lock | N/A | N/A | N/A | **Partial (live controls unlocked; Wave 2)** |
| **Panic Fade-Out** | No dedicated | No dedicated | OSC macro only | No dedicated | MIDI Panic (`P`) | Stop fade + MIDI | Click mute | 2-tap Stop fade | No | No | No | **No (0 ms hard cuts; Wave 2)** |
| **High-Contrast Stage HUD** | Yes + Remote | Unified UI | Performance / Canvas | Perform View | Custom Layout | Dark UI + Lyrics | Dark UI | Custom layouts | Practice UI | No | No | **No (reuses Studio timeline; Wave 2)** |
| **MIDI Foot Control / Learn** | Yes (Paid) + Out | Yes (Paid) + Out | Yes + OSC Out | Assign to MIDI | Learn benchmark | Two-way + lyrics | IAP two-way | Two-way + `.mid` | No | No | No | **No (Wave 4)** |
| **Audio Output / Multi-Out** | Up to 16/32 (Paid) | Multi-Out (Paid) | Multi-Out | Multi-Out | Multi-Out | Multi-Out | 4-ch IAP | Multi-Out (Apple) | OS default | OS default | OS default | **No (`ctx.destination` stereo L/R split; Wave 4 `setSinkId`)** |
| **Offline Reliability** | Local cache | Cloud sync risk | 100% local | 100% local | Path-fragile | 100% local | 100% local | Local cache + cloud | Cloud-only | Mostly cloud | 100% local | **Partial (local WAVs; uncached TTS/models need net)** |
| **Portable Show Backup ZIP** | Cloud sync | Cloud sync | Folder/ALS | Show folder | Concert pkg | `.st3` (proprietary) | Cloud/AirDrop | Cloud export | Cloud | No | No | **No (single-song export only; Wave 4)** |
| **Dual-Rig Failover / Pilot** | PlayAudio12/1U | No | AbleNet + hardware | No | No | No | No | No | No | No | No | **No (Deferred)** |
| **Ambient Pad Player** | Key-matched | Prime Pads | External/Clips | VSTi player | Synth patches | No | No | No | No | No | No | **No (Deferred)** |
| **Chord / Lyrics Sync** | ChartBuilder | Paid sync | `[Chord]` + lyrics | Built-in | No | ChordPro + MIDI | No | Charts/Lyrics | Auto-chords | No | No | **No (Deferred)** |

---

## 3. Ranked Feature & Quality Gaps (Verified Codebase Evidence)

> **RAM formula reference** (32-bit float PCM stereo = `duration_sec * sample_rate * 2 ch * 4 bytes * track_count`):
> * At default `ProjectMap.sample_rate = 44100` (`models.py:177,200,379`): a 4-min (240 s) 7-track song ≈ `565.3 MiB`; 8 tracks ≈ `646.0 MiB`.
> * At `48000 Hz`: 7 tracks ≈ `615.2 MiB`; 8 tracks ≈ `703.1 MiB` (plus optional `regencia_original`: `80.6–87.9 MiB`).

| Priority | Gap / Defect | Category | Verified Evidence in MaestroVS Codebase | Market / Operational Benchmark |
| :--- | :--- | :--- | :--- | :--- |
| **P0 (Security — Wave 2)** | Unvalidated `project_id` path traversal across 10+ routes + unvalidated `track_id` in `api_get_track_wav` | Security / Data Loss | `engine/maestro_engine/pipeline.py:100` (`get_project_dir`) lacks `SAFE_ID_RE`; `server.py:294–304` (`api_delete_project`), `server.py:752–769` (`api_get_track_wav`), plus `api_get_project`, `api_reseparate_project`, `api_set_regencia_source`, `api_update_regions/cues/click/trim`, `api_reset_cues`, `api_reanalyze_project`, `api_export_project`, `api_download_export`. | Reliability baseline (compare `show_plans.py:22–25:validate_show_id`). |
| **P0 (Stability — Parallel Ops)** | `LocalDemucsBackend` `stdout/stderr=PIPE` deadlock risk (>64 KB stderr) | Reliability | `engine/maestro_engine/separation_backends.py:666,702–719` reads `stderr` only after exit (unlike `_drain_stderr` at `L397` on the other backend). | Local separation hangs. |
| **P0 (Packaging — Parallel Ops)** | `electron-builder.yml` omits `.venv`, Python, `ffmpeg`, `rubberband`, `espeak-ng`, puts `frontend/dist` in `app.asar` while `server.py:987–989` mounts filesystem `FRONTEND_DIST`; `electron/main.js:70–105` ignores spawn failures | Packaging / Boot | `electron-builder.yml:1–38`, `electron/main.js:70–105`, `server.py:987–989`. | Desktop installability. |
| **P1 (Wave 1)** | Implicit count-in (`include_count_in`), `event_bar >= 1`, hardcoded `schema_version=4` in `pipeline.py:919,1198,1342`, single-pass collision scheduler, missing `"Cinco"`/`"Seis"` prewarm, unshifted `reset_cues_from_current_regions` WAV render, `"pré-roll"` in `lead_in_planner.py:114` | Authoring / Regência | `models.py:128,193,242`, `pipeline.py:919,1198,1342,2027,2219`, `regencia_scheduler.py:8`, `regencia_generator.py:311,451`, `structure_analyzer.py:72,353`, `timelineGrid.ts:33`, `App.tsx:2484,3059,3095`, `TimelineWorkspace.tsx:679,737,749`, `lead_in_planner.py:114`. | Playback count-off, BR/LATAM count-in craft. |
| **P1 (Wave 2)** | No Panic Fade-Out + 0 ms hard cuts on `stop()`/`pause()`/`seek()`; ramp-anchor jump in `hotSwapTrack` | Live Stage Safety | `MultitrackAudioEngine.ts:1178,1340–1402` cuts sources synchronously without fade-out retirement. | BandHelper 2-tap fade, MainStage `P`. |
| **P1 (Wave 2)** | Unsafe controls unlocked during Show playback (`#btn-mode-studio`, Show `<select>`/`deleteActiveShow`, `Palco E/D`, `C`/`R`/`V`/`P`/`Ctrl+Z`/`Ctrl+O`/`Enter`/`Home`) | Live Stage Safety | `TopTransportBar.tsx`, `ShowSetlistPanel.tsx`, `App.tsx:1592`, `useShowMode.ts`. | Stage Traxx 3 locks, AbleSet Safe Mode. |
| **P1 (Wave 2)** | `masterGain` & `globalTrackTrimDb` (`-6 dB` default) attenuate Click & Regência together with music; shared `masterSafetyLimiter` ducks guides in `Palco E/D` | Live Stage Audio | `MultitrackAudioEngine.ts:179,227,272,590–615,1277` (`PanMatrixNodes` feeding single `masterGain` → `masterSafetyLimiter`). | Guide/Click bus isolation. |
| **P1 (Wave 2)** | No cross-song LUFS normalization (single-stem peak ceiling `0.966` only; `03_Click_e_Regencia.wav` scales baked volumes by `0.85`/`0.95`) | Live Stage Audio | `audio_io.py:96` (`compute_linked_gain`), `exporter.py:95–97`, `click_generator.py:140`, `regencia_generator.py:550`. | BR/LATAM mixed-source loudness leveling. |
| **P1 (Wave 2)** | No Show Stage HUD (`Modo Palco`), no WakeLock, broken `.show-song-num`, unpersisted `ShowPlan.master_volume`, `mixScope="show"` override shadowing in both `applyShowMixChange` & `applyShowPresetAllTracks` | Stage UX | `App.tsx`, `TopTransportBar.tsx`, `ShowSetlistPanel.tsx`, `useShowMode.ts:645–780`. | Studio One Perform View, AbleSet Performance View. |
| **P1 (Wave 2)** | `AudioBuffer` & clip leaks (`regenciaOriginalBuffer` unaccounted, abort leak before `installBuffers`, unbounded `regenciaClipBuffers`, sticky `meterStates`, `dispose()` disconnects, `regencia_wav` decoded even in sparse mode, `Cache-Control: no-store` breaking Show HTTP caching) | Memory / Reliability | `MultitrackAudioEngine.ts:163,1006,1494`, `server.py:768`, `api.ts:361`. | Chromium PCM RAM limits (8 GB stage laptops). |
| **P1 (Wave 2)** | No Auto-Advance / inter-song countdown (`break` dividers ignored in `findNextPlayableSongIndex`) | Live Transitions | `frontend/src/utils/showMix.ts:74–90`, `App.tsx`. | Playback AutoLink, Prime Flow. |
| **P1 (Wave 3)** | No live quantized Section Loop/Vamp or Jump-to-Section; `rAF` drift + missing `backgroundThrottling: false`; sparse Regência scheduled upfront past loop end; `authKey.onended` unguarded for jumps | Live Elasticity | `electron/main.js:77–92`, `MultitrackAudioEngine.ts:1310–1356`, `TopTransportBar.tsx`, `shortcuts.ts:25`. | Playback `∞` loop, AbleSet `+LOOPFULL`. |
| **P1 (Wave 3)** | No musical key transpose (`-6..+6 st`); `job_queue.py` lacks `"transpose"` / `"transposing"` / multi-Popen `PlaybackGuard` support | Live Adaptability | `show_plans.py:44`, `tempo_quantizer.py:1179`, `job_queue.py:25–61`, `jobHelpers.ts:17–26`. | BR/LATAM vocalist key changes. |
| **P2 (Wave 4)** | No Web MIDI foot-controller mapping / Learn | Hands-Free Control | No `requestMIDIAccess` in `frontend/src/`; no permission handlers in `electron/main.js`. | Playback, Prime, AbleSet, MainStage. |
| **P2 (Wave 4)** | No Audio Output Device selector (`setSinkId`) | Hardware Routing | Hardcoded `ctx.destination`; no audio permission handler or `mac.extendInfo.NSMicrophoneUsageDescription`. | Interface routing & hot-unplug guard. |
| **P2 (Wave 4)** | No portable Show Plan backup ZIP (`.maestroshow.zip`); `archive_utils.py` caps at 64 audio files / 4 GiB / rejects `.json` & 0-audio archives | Portability | `archive_utils.py:11–13,43,75–120`, `server.py:108` (`MAX_UPLOAD_BYTES = 500 MB`). | Stage Traxx `.st3`, BandHelper export. |
| **P2 (Deferred)** | DSP/export polish (`is_percussive` unused, `librosa` fallback butt-joins, `6/8` click accents, `click_stop_sample` +60 ms bleed, 16-bit TPDF dither, `7/8`/`9/8`/`12/8` meters) & offline TTS/model bundling | Audio / Offline Craft | `tempo_quantizer.py`, `click_generator.py`, `audio_io.py`, `separation_backends.py`. | Studio-grade polish. |
| **P3 (Deferred)** | Multi-channel >2ch discrete outputs, Ambient Pads, Chords/Lyrics Sync, Dual-Rig Failover, LAN Remote, Lead/Backing Vocal Split, De-Reverb | Platform Expansion | No existing backend/UI foundation; Chromium shared-mode caps `maxChannelCount === 2`. | Pro touring ecosystems. |

---

## 4. Triage Summary: Ship Now (Waves 1–4) vs. Deferred

> **Constraints**: `<= 4` total waves, no native C++ Electron rebuilds, no paid external APIs, reusing installed `rubberband 3.3.0`, `ffmpeg n8.0.1` (`ebur128`), `Electron 33.4.11` (Chromium 130), `JobQueueManager`, and `archive_utils.py` safety checks.

| Item | Classification | Wave / Track | Rationale |
| :--- | :--- | :--- | :--- |
| **Draggable Count-In Blocks (`v4 → v5`), Dual-Frame Math, Two-Pass Scheduler, 4 Core Patterns, 2 BPM Tiers, Categorized PT-BR Catalog, `edge-tts` Circuit-Breaker, Shared `dejargon.test.ts` Scanner** | **Ship Now** | **Wave 1 (`1a` + `1b`)** | Fixes core authoring defects, `"Cinco"`/`"Seis"` omission, `schema_version=4` hardcodes, unshifted reset WAV render, and `"pré-roll"` violation. |
| **`validate_project_id` (`SAFE_ID_RE`) + `track_id` Allowlist, Two-Stage Panic Fade (`Shift+Esc`), Anti-Pop Ramps, Independent Guide/Music Bus (`guideVolume` default `-6 dB`), `ffmpeg ebur128` LUFS Normalization, Auto-Advance, Stage Safe Lock, `Modo Palco` HUD + WakeLock, Hardened `PreloadedSlot` (`1.4 GiB`, mono click, skip sparse `regencia.wav`), Conditional HTTP Caching** | **Ship Now** | **Wave 2** | Closes P0 path traversal before new endpoints; protects live gigs from cuts/pops/loudness swings/OOMs without adding Python deps or YAGNI multi-slot LRU. |
| **Lookahead Quantized Section Loop/Vamp (`backgroundThrottling: false`, lookahead sparse Regência), Jump-to-Section Pills, Song Key + Parallel `rubberband -3 -p` Transposition (`heavy` lane, `transpose_drums` cache key, per-variant LUFS, atomic batch swap)** | **Ship Now** | **Wave 3** | Eliminates `rAF` drift and enables chorus vamps, instant recovery jumps, and cached pre-show key shifts. |
| **Web MIDI Learn & Foot Control, `setSinkId` Output Selector + Hot-Unplug Guard, `.maestroshow.zip` Backup/Export/Restore (`inspect_show_backup_archive`, `regencia_wav_dirty` flush, excludes `transpositions/`)** | **Ship Now** | **Wave 4** | Native Chromium 130 APIs + extended ZIP validation; completes hands-free control and rig migration. |
| **`electron-builder.yml` Python/binary bundling, `electron/main.js` spawn error UX, `LocalDemucsBackend` stderr drain thread** | **Parallel Release-Eng Track** | Pre-release / Ops | Required for distributable installers; orthogonal to interactive feature waves. |
| **Native ASIO / >2ch Discrete Multi-Out, Real-Time Mid-Song Pitch/Stretch, Ambient Pads, Chords/Lyrics, LAN Remote, Dual-Rig Failover, MIDI Out/LTC, Vocal Split/De-Reverb, `<audio>` Streaming, Cloud Sync** | **Deferred Platform Bets** | Non-Goals | Require C++ addons, neural bloat, cloud ops, or break sample-accurate phase alignment. |