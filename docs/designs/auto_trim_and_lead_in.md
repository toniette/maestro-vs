# Auto-Trim Conservador Não-Destrutivo, Margem de Entrada e Anúncio de Faixa

*   **Author:** toniettebusinessgroup
*   **Status:** Proposed
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

Este documento especifica o auto-trim conservador e não-destrutivo de silêncio digital e ruído de fundo no início e no fim das faixas do MaestroVS, a parada antecipada do Click antes da cauda natural de reverb/decay e o anúncio falado opcional do nome da música na Regência antes da contagem ("Um, dois, três, quatro").

O objetivo é eliminar compassos vazios no começo, metrônomo batendo no vazio no final e vazamento de ruído pré-música sob a pré-contagem, preservando intactos `source.*` e `raw_stems/*.wav` para que qualquer ajuste manual no estúdio recalcule em segundos (sem re-executar separação neural) e mantenha intactas as regiões de andamento, cues de regência e o balanço do mixer. Esta especificação opera como par arquitetural de [sota_stem_separation_pipeline.md](./sota_stem_separation_pipeline.md) e preserva todas as suas invariantes (float32 em `raw_stems/`, ganho vinculado `G`, conservação da cama harmônica `guitar + piano + other`, bypass RubberBand R3 `<= 4 ms` e troca atômica de arquivos).

## The Problem

A inspeção do código atual (`engine/maestro_engine/` e `frontend/src/`) expôs seis falhas concretas no tratamento das bordas temporais e da pré-contagem:

1. **Compassos fantasma e atraso na detecção de downbeat no início**: em `tempo_quantizer.py`, `_fit_linear_beat_grid` e `_track_beats_per_segment` preenchem batidas retroativamente até `t = 0.0`, e `_detect_downbeat_offset` ignora o descarte de anacruse quando `beats_orig[offset] >= 2.5s`. Qualquer silêncio digital ou ruído de fundo inicial de poucos segundos gera compassos vazios antes da entrada real da banda.
2. **Vazamento de ruído cortado de volta na pré-contagem**: em `quantize_stems()`, a emenda de *pickup* (`pickup_len = min(origin_sample, count_in_samples)`) puxa áudio bruto desde o sample `0` de `raw_stems/`, reintroduzindo ruído de sala/hiss exatamente sob o click e a contagem falada.
3. **Click tocando no vazio e esticamento indevido da cauda final**: `analyze_tempo_regions()` estende `beats_orig` até `duration_orig` completando um compasso inteiro, `build_quantized_grid_from_regions()` ancora o último par do RubberBand em `(orig_body_samples, quant_total_samples)` e `click_generator.py` emite cliques até `regions[-1].end_bar`. Cortar o fim antes da quantização distorce a razão de time-stretch do último compasso; não cortar deixa o click batendo na cauda de reverb ou no silêncio final.
4. **Risco de dessincronia em `rerender_guides_only()` e no frontend**: hoje, `ClickSettings.count_in_bars` tem limite `le=4` e é duplicado em `ProjectMap.count_in_bars`. Se um anúncio de faixa na Regência alterar a quantidade de compassos de pré-roll, `rerender_guides_only()` em `pipeline.py` não re-alinha os stems, `App.tsx` (`handleApplyRegencia`) recarrega apenas `regencia.wav` e `MultitrackAudioEngine.reloadSingleTrack()` usa `Math.max(this.durationSec, audioBuf.duration)` (nunca encolhendo a duração). Além disso, `regencia_generator.py` move cues do Compasso 1 para `t_speak = 0.05` quando `count_in_bars >= 2`, causando colisão direta com o anúncio da faixa.
5. **Arredondamento independente em segundos quebrando igualdade exata de samples**: `total_duration_quant` é arredondado em 4 casas decimais (`round(..., 4)`) e cada gerador (`quantize_stems`, `click_generator`, `regencia_generator`) converte novamente para samples inteiros de forma independente, permitindo divergência de `±1–4` samples entre faixas em `tracks/`.
6. **Gravações não-atômicas e ausência de visibilidade de bordas no estúdio**: `rerender_regions_and_quantization()` e `rerender_guides_only()` gravam diretamente em `tracks/` sem staging nem lock síncrono por `project_id`. No frontend, `tracks[*].peaks` reflete apenas áudio já cortado (em amplitude linear, ocultando pads suaves em `-45 dBFS`), `currentBarBeat` exibe `PRE:5, PRE:6...` em pré-rolls multi-compasso e o `TimelineWorkspace` não desenha linhas de compasso nem zonas distintas de anúncio/contagem antes do Compasso 1.

## Goals

*   **G1 — Auto-Trim Conservador Não-Destrutivo**: detectar automaticamente silêncio digital e ruído de fundo de baixo nível no início e no fim a partir de `source.*` (nunca alterando `source.*` nem `raw_stems/*.wav`), errando sempre para o lado conservador para preservar entradas suaves (dedilhado, pad, respiração) e o *decay* natural de reverb/pratos.
*   **G2 — Ajuste Manual e Recálculo Leve Preservando Edições**: permitir ajustar manualmente os cortes de início/fim no estúdio e reverter para `Auto` ou `Original (sem corte)`, recalculando apenas recorte/fade/guias sem re-executar separação neural e preservando regiões de BPM, cues de regência e estados do mixer (`mute`/`solo`/`fader`/`pan`).
*   **G3 — Pré-Roll Alinhado com Click desde `t = 0` e Anúncio de Faixa Opcional**: manter o click contínuo desde `t = 0` durante todo o pré-roll; oferecer anúncio falado opcional e editável do nome da música na Regência (inicialmente vazio e desabilitado por padrão), com isolamento temporal estrito contra a contagem falada e contra cues do Compasso 1.
*   **G4 — Parada Antecipada do Click e Fade-Out Final Sem Margem Extra**: permitir que o click pare no fim da atividade musical útil (antes da cauda de reverb/decay), com override manual, aplicando fade-out suave e idêntico nos 6 stems musicais logo após o *decay* natural, sem adicionar silêncio extra obrigatório.
*   **G5 — Invariante de 0 Samples de Diferença e Segurança Operacional**: garantir comprimento idêntico em samples inteiros entre as 8 faixas do estúdio (`click`, `regencia` e 6 stems) e os WAVs exportados (44,1 kHz e 48 kHz), com staging atômico (`_swap_dir_atomic`), lock por `project_id` e retrocompatibilidade total com projetos legados `v1`/`v2` (migração *no-op*).
*   **G6 — Observabilidade e Clareza no Estúdio**: registrar telemetria de trim, ruído medido (dBFS), parada do click, duração do anúncio e avisos de fallback de TTS em `ProcessingTelemetry` (e `mapa_vs.json`); exibir rótulos claros em PT-BR no `TimelineWorkspace`, LCD de transporte e inspetores.

## Non-Goals

*   **NG1 — Classificação semântica de fala, aplausos ou vinhetas de videoclipe**: o escopo é estritamente silêncio digital e ruído de fundo de baixo nível.
*   **NG2 — Corte destrutivo em `source.*` ou `raw_stems/*.wav`**: os arquivos base permanecem imutáveis para suportar ajuste manual e re-análise sem perda.
*   **NG3 — Alças arrastáveis diretamente no canvas principal da timeline na v1**: os controles de ajuste manual ficam no inspetor com botão explícito de aplicar (sem re-render ao arrastar).
*   **NG4 — Trim ou fade independente por stem**: os 6 stems compartilham exatamente os mesmos limites de corte e envelope de fade para preservar fase, ganho vinculado `G` e reconstrução da cama harmônica.
*   **NG5 — Separação neural parcial com *overlap-add* nas bordas na v1**: pular silêncio morto antes do BS-RoFormer/Demucs com costura preguiçosa nas bordas fica fora de escopo inicial devido à complexidade de manutenção.

## Open Questions

Todas as decisões arquiteturais iniciais (`OQ1`, `OQ2`, `OQ3`) foram resolvidas pelo autor e incorporadas ao *Technical Plan* abaixo:

*   **OQ1 = Opção A (Travada)**: trim manual inicial leve travado em `<= first_beat_orig_sec` (Compasso 1 imóvel; mover o Compasso 1 exige ação explícita `Re-analisar`).
*   **OQ2 = Opção C (Travada)**: o anúncio do nome da faixa reaproveita compassos vazios já existentes em `count_in_bars >= 2` e expande dinamicamente apenas pelos compassos extras necessários quando o clipe não couber (com teto de segurança e aviso explícito em fallback offline).
*   **OQ3 = Opção A (Travada)**: o inspetor exibe uma mini-waveform compacta do `source.*` em escala dB (`source_peaks_db`, omitido de `mapa_vs.json`), combinada com campos numéricos (`Início (s)`, `Fim (s)`, `Fade-out (ms)`), botões `Auto` / `Original` e `Aplicar`.

## Critical User Journeys (CUJs)

### CUJ 1: Importação Nova com Auto-Trim Conservador e Click sem Vazio
*   **Given**: Usuário importa uma faixa de estúdio contendo 3 s de silêncio/hiss (`-60 dBFS`) no início, um dedilhado suave de entrada e 8 s de cauda de reverb + silêncio no final.
*   **When**: O pipeline completo (`run_full_pipeline`) processa a faixa com as configurações padrão (anúncio desabilitado e vazio).
*   **Then**: `source.*` e `raw_stems/*.wav` são preservados intactos; o auto-trim remove apenas o silêncio/ruído conservadoramente sem cortar o ataque do dedilhado nem o decay natural; a análise de andamento detecta o Compasso 1 sem compassos fantasma; nenhum ruído cortado vaza sob a contagem; o click para antes da cauda de decay; um fade-out suave e idêntico encerra os 6 stems; todas as 8 faixas em `tracks/` têm exatamente o mesmo número de samples.

### CUJ 2: Ajuste Manual do Trim no Estúdio com Recálculo Leve
*   **Given**: Usuário já importou a música, ajustou manualmente uma região de BPM e editou cues de regência, e quer recuperar mais 1 s do início (ou encurtar o final em 2 s).
*   **When**: Usuário altera os limites de trim no inspetor e confirma a aplicação (ou clica em `Auto` / `Original`).
*   **Then**: O backend aplica lock no `project_id`, recarrega `raw_stems/` sem chamar separação neural, preserva integralmente as regiões de BPM, os cues editados e os estados do mixer, grava em staging e efetua troca atômica em `tracks/` + `project.json`, mantendo 0 samples de diferença entre todas as faixas e recarregando os buffers no estúdio.

### CUJ 3: Ativação do Anúncio do Nome da Faixa na Regência
*   **Given**: Projeto aberto com `count_in_bars = 1` e anúncio desabilitado/vazio.
*   **When**: Usuário habilita o anúncio na Regência, informa um título curto (ex.: `"Então Foge"`), ouve o preview e aplica.
*   **Then**: O backend reserva o espaço de pré-roll antes da contagem sem alterar `config.click.count_in_bars`, mantém o click tocando desde `t = 0` em todos os compassos do pré-roll, impede colisão entre anúncio, cues do Compasso 1 e contagem falada, atualiza todos os 8 WAVs atomicamente e faz recarga completa dos buffers no estúdio preservando o mixer. Ao desabilitar o anúncio, o pré-roll retorna ao `count_in_bars` original configurado pelo usuário.

### CUJ 4: Abertura e Exportação de Projeto Legado (`v1`/`v2`)
*   **Given**: Projeto salvo anteriormente (`schema_version = 1` ou `2`, sem campos de trim ou anúncio, podendo ter `source_num_samples = null`).
*   **When**: O MaestroVS lista, abre ou exporta o projeto.
*   **Then**: A migração aplica defaults *no-op* (`trim` desativado, anúncio desabilitado/vazio, parada automática do click inalterada até ação explícita), nenhum WAV existente é reescrito ao abrir e a exportação em 44,1 kHz ou 48 kHz mantém paridade exata em samples entre todos os arquivos gerados.

## Technical Plan (Architecture)

### 1. Invariante de Coordenadas e Fluxo de Dados

Todas as âncoras originais (`trim.start_sample`, `trim.end_sample`, `trim_analysis.auto_start_sample`, `trim_analysis.auto_end_sample`, `beat_times_orig`, `regions[*].start_time_orig/end_time_orig` e `first_beat_orig_sec`) residem exclusivamente no espaço imutável de `source.*` / `raw_stems/*.wav` (`[0, source_num_samples]`). Nenhum módulo fatia `source.*` ou `raw_stems/*.wav` no disco.

```text
source.<ext> (imutável)  +  raw_stems/*.wav (float32, imutáveis)
         │
         ├──► [1. audio_trimmer.py]  (análise sobre source.*, nunca raw_stems)
         │       ├─► TrimAnalysis (auto_start/end_sample, floor dBFS, confidence)
         │       ├─► source_peaks_db (600–900 bins comprimidos em dB, só no studio)
         │       └─► effective (trim_start_sample, trim_end_sample)
         │              (se mode == "manual": start clamped <= first_beat_orig_sample)
         │
         ├──► [2. tempo_quantizer.analyze_tempo_regions]  (apenas import / Re-analisar)
         │       └─► Analisa slice [trim_start_sample : trim_end_sample]
         │           e soma +trim_start_sec de volta em todos os *_orig
         │
         ├──► [3. lead_in_planner.py]  (planejador puro de pré-roll)
         │       ├─► Entrada: config.click.count_in_bars, include_count_in,
         │       │            announce_track_name, track_name_text, voice, rate,
         │       │            Região 1 BPM/compasso, duração real medida do clipe TTS
         │       └─► Saída: LeadInPlan (reused_bars, extra_announcement_bars,
         │                              total_lead_in_bars, lead_in_samples,
         │                              announcement_window, count_in_start_sample)
         │
         ├──► [4. _render_tracks_to_dir()]  (orquestrador único com staging atômico)
         │       ├─► Quantização (ou bypass R3 <= 4 ms) dos 6 stems a partir de origin_sample
         │       ├─► Pickup clampado em [max(trim_start_sample, origin_sample - lead_in_samples), origin_sample]
         │       │   + fade-in raised-cosine curto se trim_start_sample > 0
         │       ├─► Mapeia trim_end_sample para tail_quant_samples SEM distorcer timemap final
         │       ├─► Define total_target_samples = lead_in_samples + tail_quant_samples (INT único)
         │       ├─► Aplica fade-out raised-cosine idêntico nos 6 stems se trim_end_sample < source_num_samples
         │       ├─► Calcula ganho vinculado G sobre os 6 stems JÁ cortados/quantizados
         │       ├─► detect_tail_click_stop_sample (varredura estrita de trás p/ frente ou override manual)
         │       ├─► generate_click_track(..., total_target_samples, click_stop_sample) — Click desde t=0
         │       ├─► generate_regencia_track(..., LeadInPlan, total_target_samples) — zero colisão
         │       └─► assert len(track) == total_target_samples para todos os 8 WAVs
         │
         └──► [5. Commit Atômico sob PROJECT_LOCKS[project_id]]
                 _swap_dir_atomic(staging_tracks, tracks/) + save_project_map(project.json)
```

### 2. Decomposição em Quatro Componentes Desacoplados

#### A. Detector Conservador e Envelope (`engine/maestro_engine/audio_trimmer.py` + helpers em `audio_io.py`)
*   **Entrada autoritativa**: `full_audio` decodificado de `source.*` (evita névoa/resíduo do separador neural em `raw_stems/`).
*   **Parâmetros conservadores**:
    *   Filtro passa-altas somente para análise (`butter/sosfiltfilt`, 4ª ordem, `45 Hz`, já disponível via `scipy.signal`) para ignorar *rumble*/DC/hum de 60 Hz na detecção (sem filtrar o áudio salvo).
    *   Janela RMS de `20 ms`, hop de `10 ms`, combinação estéreo **`max(rms_L, rms_R)`** (preserva guitarras/reverbs hard-panned).
    *   Estimativa do *noise floor* por borda (percentil 15 das janelas externas até 5 s ou 10% da faixa, checando estacionariedade/baixo fluxo espectral para não confundir *cold start* musical com ruído), **travada por teto absoluto de `-45,0 dBFS`** (nada acima de `-45 dBFS` é classificado como ruído de fundo).
    *   Limiar de silêncio digital: `-70,0 dBFS`; limiar ativo: `max(-62,0 dBFS, min(-45,0 dBFS, floor_db + 10,0 dB))`.
    *   **Histerese *inward-outward***:
        *   *Início*: exige sustentação mínima de `50 ms` acima do limiar ativo (imune a estalos isolados de 5 ms), caminha de volta até cruzar `floor_db + 3 dB` e aplica **pre-pad conservador de `150 ms`**. Se `trim_start_sample > 0`, aplica *fade-in raised-cosine* curto (`10 ms`).
        *   *Fim*: exige queda sustentada abaixo do limiar de cauda por `400 ms`, caminha até o fim do decay e aplica **post-pad conservador de `350 ms`**. Se `trim_end_sample < source_num_samples`, aplica *fade-out raised-cosine* configurável (`tail_fade_out_ms`, padrão `120 ms`, intervalo `0..1000 ms`). Se `trim_end_sample == source_num_samples` (final seco), **não** aplica fade-out.
    *   **Bailout seguro**: se duração sobrevivente `< 2,0 s`, se o corte remover `> 90%` do áudio ou se não houver contraste SNR (`p90 - floor < 10 dB`), retorna `[0, source_num_samples]` e registra aviso em `ProcessingTelemetry.warnings`.
*   **Mini-waveform em escala dB (`compute_source_peaks_db`)**: `800` bins ao longo de `source.*` usando `max(|L|, |R|)` convertido para `[0, 1]` via mapeamento `[-72 dBFS, 0 dBFS]` (exibindo pads suaves em `-45 dBFS` com ~37% da altura visual). Omitido de `mapa_vs.json` na exportação.
*   **Parada antecipada do Click (`detect_tail_click_stop_sample`)**:
    *   Roda apenas em modo automático (`click.stop_before_tail == True` e `click.manual_stop_bar is None`), varrendo **exclusivamente de trás para frente** a partir de `tail_quant_samples` (nunca desliga click em quebras no meio da música).
    *   Usa energia/fluxo de transiente no **mix completo dos 6 stems** (não apenas `drums`, para não matar o click em outros acústicos de voz e piano). Detecta o último tempo com atividade musical acima de `max(-42 dBFS, song_p85_db - 22 dB)` ou novo transiente claro antes da cauda monotonicamente decrescente, e encaixa no tempo exato da grade (ex.: Tempo 1 do último compasso batido, para manter o hit final e silenciar o restante).
    *   Saída sempre `click_stop_sample <= total_target_samples`; `click.wav` recebe silêncio digital exato de `click_stop_sample` até `total_target_samples`.

#### B. Planejador Puro de Pré-Roll e Anúncio (`engine/maestro_engine/lead_in_planner.py`)
Separa rigorosamente o desejo do usuário (`config.click.count_in_bars`, mantido em `0..4` para compatibilidade de rollback `v2`) dos compassos derivados:

*   **Medição prévia do TTS**: quando `announce_track_name == True` e `track_name_text.strip() != ""` (máx. `80` caracteres), sintetiza/carrega do cache o clipe usando `synthesize_cue_phrase()` com `voice` e `speech_rate` atuais e mede `announcement_sec` real e sua proveniência (`edge-tts | espeak-ng | beep_fallback`).
    *   **Regra anti-bip**: se retornar `beep_fallback`, **não** toca bip de 660 Hz como nome da faixa nem expande o pré-roll; mantém `announcement_active = False` e registra aviso explícito em `ProcessingTelemetry.warnings`.
    *   Se `espeak-ng` (offline) for usado, registra aviso em `ProcessingTelemetry.warnings` indicando possível variação de duração frente à voz neural.
*   **Reaproveitamento de compassos vazios (OQ2 = C)**:
    *   Seja `bar_dur = first_reg.time_signature_num * (60.0 / first_reg.target_bpm)`, `start_offset = 0.05 s`, `min_gap = 0.25 s`.
    *   `needed_sec = start_offset + announcement_sec + min_gap`.
    *   `needed_bars = min(MAX_EXTRA_BARS, max(1, ceil(needed_sec / bar_dur)))` (com `MAX_EXTRA_BARS = 4`).
    *   `spoken_count_in_reserved = 1 if (include_count_in and count_in_bars >= 1) else 0`.
    *   `free_existing_bars = max(0, count_in_bars - spoken_count_in_reserved)`.
    *   `reused_bars = min(free_existing_bars, needed_bars)`.
    *   `extra_announcement_bars = max(0, needed_bars - reused_bars)`.
    *   `total_lead_in_bars = count_in_bars + extra_announcement_bars`.
    *   Tabela de casos (todas as combinações):
        1. `announce=False` ou texto vazio → `extra=0`, `reused=0`, `total = count_in_bars`.
        2. `announce=True`, `count_in=0`, `include_count_in=*` → `free=0`, `extra=needed_bars`, Click toca de `t=0` em todos os compassos do anúncio, sem contagem falada, Compasso 1 entra logo após.
        3. `announce=True`, `count_in=1`, `include_count_in=True` → `free=0`, `extra=needed_bars` (anúncio nos compassos `0..needed-1`, contagem falada no último compasso).
        4. `announce=True`, `count_in=2`, `include_count_in=True` → `free=1` (reaproveita o 1º compasso vazio!); se `needed_bars == 1`, `extra=0` (`total=2`); se `needed_bars == 2`, `extra=1` (`total=3`).
        5. `announce=True`, `count_in>=1`, `include_count_in=False` → `free=count_in_bars` (todos os compassos existentes estão livres para anúncio; só expande se `needed_bars > count_in_bars`).
*   **Correção da colisão com cues do Compasso 1**: remove o atalho `t_speak = 0.05` em `regencia_generator.py`. Cues do Compasso 1 só são falados se couberem estritamente após `announcement_end + 0.15 s` e antes de `count_in_start_sample` (ou do Compasso 1 quando não há contagem falada); caso contrário, são suprimidos durante a renderização (mantidos intactos em `project.cues`).
*   **Compatibilidade com `v2`**: `ProjectMap.count_in_duration_sec` continua igual ao deslocamento exato `t=0 → Compasso 1 Tempo 1` (`lead_in_samples / sr`), enquanto `ProjectMap.count_in_bars` mantém `total_lead_in_bars` apenas como alias de leitura para clientes antigos, com campos explícitos `announcement_bars`, `reused_announcement_bars`, `extra_announcement_bars`, `lead_in_bars` e `config.click.count_in_bars` preservando o valor original do usuário (`0..4`).

#### C. Mapeamento da Cauda Final sem Distorcer RubberBand e Paridade de Samples
*   Em `build_quantized_grid_from_regions()`, os pares do RubberBand (`timemap_pairs`) são construídos sobre a grade musical até o último compasso; se `trim_end_sample` cair **após** ou **antes** da borda inteira do último compasso:
    *   `tail_quant_samples` é obtido projetando `trim_end_sample - origin_sample` de forma linear por partes em `timemap_pairs` (razão `1:1` em `bypass_identity`, ou razão da última região fora do último par), **sem** alterar os pesos de estiramento do último compasso.
    *   `quantize_stems()` executa o warp sobre o corpo necessário e fatia/faz padding para exatamente `total_target_samples = lead_in_samples + tail_quant_samples` (inteiro único).
    *   `regions` e `cues` permanecem intactos em `project.json` mesmo se o usuário reduzir `trim_end_sample` manualmente abaixo de `regions[-1].end_bar`; cues cujo `time_quant >= total_target_samples / sr` apenas não são emitidos na renderização da Regência (se o usuário expandir o fim novamente, voltam automaticamente).
    *   **Ganho vinculado `G`**: calculado em `compute_linked_gain()` **após** trim, quantização e fade, garantindo que estalos descartados nas bordas não atenuem a música inteira.
    *   **Asserção obrigatória**: `_render_tracks_to_dir()` valida `arr.shape[1] == total_target_samples` para todas as 8 faixas (`click`, `regencia` + 6 stems) antes de persistir e registrar em log.

#### D. Schema `v3`, Atomização, Concorrência e Endpoints (`models.py`, `pipeline.py`, `server.py`)
*   Novos sub-modelos em `models.py` (`schema_version = 3`):
    *   `TrimSettings`: `enabled: bool = True` (novos projetos; `False` em migrados `v1`/`v2`), `mode: Literal["auto", "manual"] = "auto"`, `start_sample: int = 0`, `end_sample: Optional[int] = None`, `tail_fade_out_ms: int = Field(default=120, ge=0, le=1000)`.
    *   `TrimAnalysis`: `auto_start_sample: int = 0`, `auto_end_sample: Optional[int] = None`, `head_floor_db: Optional[float] = None`, `tail_floor_db: Optional[float] = None`, `confidence: float = 0.0`, `bailout_reason: Optional[str] = None`.
    *   Em `ClickSettings`: `stop_before_tail: bool = True`, `manual_stop_bar: Optional[int] = Field(default=None, ge=1)`, `manual_stop_beat: Optional[float] = Field(default=None, ge=1.0)`.
    *   Em `RegenciaSettings`: `announce_track_name: bool = False`, `track_name_text: str = Field(default="", max_length=80)`.
    *   Em `ProjectMap`: `trim_analysis: Optional[TrimAnalysis] = None`, `source_peaks_db: List[float] = []` (omitido em `mapa_vs.json`), `announcement_bars: int = 0`, `reused_announcement_bars: int = 0`, `extra_announcement_bars: int = 0`, `lead_in_bars: int = 1`, `total_num_samples: int = 0`, `click_stop_sample: Optional[int] = None`, `announcement_duration_sec: float = 0.0`.
    *   Em `ProcessingTelemetry`: `trim_mode`, `head_trim_sec`, `tail_trim_sec`, `head_floor_db`, `tail_floor_db`, `tail_fade_out_ms`, `click_stop_sec`, `announcement_engine`, `announcement_duration_sec`, `announcement_bars`, `lead_in_bars`, `total_num_samples`, `stage_timings_sec["trim_sec"]`.
*   **Migração `migrate_project_map()` (`v1`/`v2` → `v3`)**: *no-op* estrito (`config.trim.enabled = False`, `config.regencia.announce_track_name = False`, `config.regencia.track_name_text = ""`, `config.click.stop_before_tail = False` em legados para não mudar comportamento existente, `total_num_samples = 0` resolvido lazy se necessário). Nunca reescreve WAVs ao carregar. Se `source_num_samples` for `None` (v1), faz backfill lazy ao abrir o trim ou re-renderizar.
*   **Unificação de renderização e concorrência**:
    *   Todos os 5 entrypoints (`run_full_pipeline`, `rerender_regions_and_quantization`, `reseparate_project`, `reanalyze_project_from_raw_stems`, `rerender_guides_only`) e o novo `rerender_trim_and_lead_in()` convergem em `_render_tracks_to_dir()` gravando em staging irmão e promovendo via `_swap_dir_atomic()` + `save_project_map()`.
    *   `server.py` adiciona `PROJECT_LOCKS: Dict[str, threading.Lock]` adquirido em **todas** as mutações síncronas (`PUT /regions`, `PUT /cues`, `PUT /click`, `PUT /trim`, `POST /reanalyze`, `DELETE`) em conjunto com `_ensure_project_not_busy()` (`HTTP 409`).
    *   `rerender_guides_only()` compara o novo `LeadInPlan` (`total_lead_in_bars`, `lead_in_samples`) e `total_num_samples` com o projeto salvo; se mudarem, escala automaticamente para re-alinhamento completo dos 8 WAVs via `_render_tracks_to_dir()`.
    *   **Endpoints**:
        *   `PUT /api/projects/{project_id}/trim` — aceita `TrimSettings`, aplica clamp `start_sample <= first_beat_orig_sample` (OQ1 = A), recalcula de forma leve a partir de `raw_stems/`, retorna `ProjectMap` atualizado.
        *   Reuso direto de `POST /api/voice/preview` (já existente em `server.py:552`) para ouvir o anúncio do nome da faixa antes de aplicar.

### 3. Frontend e Ergonomia de Palco
*   **Mini-waveform de trim (`OQ3 = A`)**: novo componente compacto `TrimPanel.tsx` dentro do inspetor (ex.: aba `Click & WAV`, mantendo controles de borda e parada do click coesos, com aviso de "Recálculo leve · não re-separa stems"), renderizando `source_peaks_db` em SVG com áreas sombreadas para o trecho cortado, marcador da detecção `Auto`, linha vertical do Compasso 1 (`Limite do início`), campos numéricos (`Início (s)`, `Fim (s)`, `Fade-out (ms)`), controle de `Parada do Click` (`Automática antes da cauda` / `Compasso:Tempo` manual / `Até o fim`), botões `Auto` e `Original`, e `Aplicar`.
*   **Anúncio da Faixa em `CueInspector.tsx`**: toggle `Anunciar nome da música` (desabilitado e vazio por padrão), campo de texto (máx. `80` caracteres), botão `Ouvir` (reusando `/api/voice/preview`), resumo do orçamento de compassos (`Reaproveita X comp. · Adiciona Y comp. · Pré-roll total: Z comp.`). Desbloqueia opções `0..4` em `count_in_bars` nos selects de `ImportModal.tsx` e `ExportInspector.tsx`.
*   **Recarga segura de áudio e estado `dirty` em `App.tsx`**:
    *   Quando `PUT /cues`, `PUT /click` ou `PUT /trim` alterar `lead_in_duration_sec` ou `total_duration_sec`, o frontend **não** chama `reloadSingleTrack`; executa `openProjectIntoStudio(updated, Date.now(), true)` preservando mixer (`fader`/`pan`/`mute`/`solo`), e corrige `handleApplyQuantization()` para também passar `preserveMix = true`.
    *   `MultitrackAudioEngine.reloadSingleTrack()` deixa de travar em `Math.max`, e `loadProjectTracks()` descarta referências antigas de `AudioBuffer` antes de decodificar novos.
    *   Inclui `trimDirty` e `clickDirty` no guard de alterações não salvas (re-separação / troca de projeto).
*   **Visualização de pré-roll multi-compasso e parada do click**:
    *   `App.tsx` (`currentBarBeat`) e `TopTransportBar.tsx`: em vez de `PRE:5, PRE:6...`, exibem contagem por compasso (`-2:1 .. -2:4`, `-1:1 .. -1:4`, depois `001:1`).
    *   `TimelineWorkspace.tsx`: desenha linhas de compasso dentro do pré-roll, rotulando sub-zonas `Anúncio` e `Contagem`, o fade-out final e o marcador vertical onde o Click para antes da cauda.

## Alternatives Considered

### Alternativa A: `librosa.effects.trim` puro em `source.*` ou `raw_stems/`
*   **Pros**: reutiliza função já instalada sem escrever DSP adicional.
*   **Cons**: usa `top_db` relativo ao pico global sem filtro passa-altas nem histerese; falha em ruído estacionário de `-50 dBFS`, é enganado por estalos isolados de 5 ms e corta entradas suaves ou caudas longas em faixas de alta dinâmica. Em `raw_stems/`, sofre ainda com névoa residual do separador neural e gera limites divergentes entre os 6 stems.
*   **Reason for Rejection**: risco inaceitável de corte destrutivo em entradas suaves e falha na remoção de *noise floor* real.

### Alternativa B: Corte destrutivo de `source.*` antes da separação neural
*   **Pros**: economiza segundos/minutos de CPU na separação de caudas mortas.
*   **Cons**: impede recuperar manualmente qualquer parte cortada sem reimportar o arquivo original e invalida o recálculo leve sem nova separação.
*   **Reason for Rejection**: Rejected by author — requisito explícito de trim não-destrutivo e recálculo leve preservando `source.*` e `raw_stems/*.wav`.

### Alternativa C: Separação neural parcial com *overlap-add* nas bordas
*   **Pros**: evita processar silêncios longos (>30 s) no BS-RoFormer/Demucs mantendo possibilidade de expansão manual posterior.
*   **Cons**: adiciona metadados de janela separada, costura *overlap-add* de 2 s, casos de borda em `reseparate_project()` e complexidade desproporcional para faixas de estúdio normais.
*   **Reason for Rejection**: adiado para *Future Improvements*; só se justifica se arquivos com silêncio morto muito longo virarem gargalo real.

### Alternativa D: Mutar `ClickSettings.count_in_bars` diretamente ao ativar anúncio
*   **Pros**: evita adicionar campos extras de pré-roll no `ProjectMap`.
*   **Cons**: viola o limite Pydantic `le=4`, quebra rollback para `v2`, apaga a preferência original de pré-contagem do usuário ao desabilitar o anúncio e agrava a dessincronia entre abas.
*   **Reason for Rejection**: risco de perda de preferência do usuário e quebra de compatibilidade retroativa.

### Alternativa E: Aplicar trim apenas na exportação (`exporter.py`)
*   **Pros**: simplifica `MultitrackAudioEngine` e `TimelineWorkspace` mantendo buffers do estúdio inalterados.
*   **Cons**: faz o áudio ouvido no estúdio divergir do pacote exportado para o palco (quebra WYSIWYG e paridade de duração).
*   **Reason for Rejection**: viola a invariante central de que as 8 faixas do estúdio e da exportação têm exatamente o mesmo comprimento e conteúdo.

### Alternativa F: Permitir trim manual inicial além do Compasso 1 com reindexação (`OQ1 = B`)
*   **Pros**: permite remover compassos inteiros iniciais sem acionar `Re-analisar`.
*   **Cons**: exige remapeamento complexo de `start_bar`/`end_bar`, tratamento de cues órfãos e gera ambiguidade de fase quando o corte cai fora do downbeat.
*   **Reason for Rejection**: Rejected by author (`OQ1 = A`) — manter o Compasso 1 imóvel no recálculo leve e delegar mudança de Compasso 1 ao `Re-analisar` preserva integralmente regiões e cues editados.

### Alternativa G: Expansão sempre somada ou 1 compasso fixo para o anúncio (`OQ2 = A/B`)
*   **Pros**: expansão sempre somada separa visualmente anúncio e contagem; regra fixa de 1 compasso é sempre constante.
*   **Cons**: somar compasso extra mesmo quando já há `count_in_bars >= 2` desperdiça tempo antes da música; fixar em 1 compasso corta títulos longos em BPMs rápidos.
*   **Reason for Rejection**: Rejected by author (`OQ2 = C`) — reaproveitar compassos vazios de `count_in_bars >= 2` e expandir apenas quando não couber equilibra economia de pré-roll e zero truncamento.

### Alternativa H: Controles numéricos puros sem mini-waveform do `source.*` (`OQ3 = B`)
*   **Pros**: evita serializar `source_peaks_db` e criar o componente `TrimPanel` com SVG.
*   **Cons**: obriga o usuário a ajustar bordas às cegas por tentativa-e-erro, pois `tracks[*].peaks` omite o áudio cortado e oculta sinais de `-45 dBFS`.
*   **Reason for Rejection**: Rejected by author (`OQ3 = A`) — a visualização em escala dB no inspetor viabiliza ajustes manuais precisos.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Performance & Latência**:
    *   `detect_conservative_trim_bounds()` + `compute_source_peaks_db()` em CPU: `< 250 ms` para faixa estéreo de 4 min em 44,1 kHz.
    *   Recálculo leve (`PUT /api/projects/{id}/trim` ou anúncio) em projetos `bypass_identity`: `< 3 s` (sem RubberBand, sem separação neural). Em projetos multi-região com RubberBand R3, paralelização opcional dos 6 stems via `ThreadPoolExecutor` e aplicação explícita via botão `Aplicar` (nunca durante digitação/arraste).
    *   Memória no frontend: `loadProjectTracks()` descarta referências anteriores de `AudioBuffer` antes de decodificar os novos buffers, evitando picos de GC/RAM durante múltiplos ajustes seguidos.
*   **Armazenamento & Tamanho do JSON**:
    *   `source_peaks_db` (`800` floats arredondados em 3 casas) adiciona `~4–5 KB` ao `project.json` e é explicitamente removido em `mapa_vs.json` na exportação.
*   **Compatibilidade, Rollout & Rollback**:
    *   `schema_version = 3` com migração idempotente *no-op* de `v1`/`v2` (nenhum WAV existente é reescrito ao abrir).
    *   `config.click.count_in_bars` permanece estritamente em `0..4` para não quebrar rollback para código `v2`.
*   **Concorrência & Integridade**:
    *   Todas as mutações síncronas usam `PROJECT_LOCKS[project_id]` + `_ensure_project_not_busy()` (`HTTP 409` se houver job neural ativo) + escrita em staging com `_swap_dir_atomic()` e asserção de igualdade exata em samples nos 8 WAVs.

--------------------------------------------------------------------------------

## Additional Resources

*   Especificação par de separação e ganho: [sota_stem_separation_pipeline.md](./sota_stem_separation_pipeline.md)
*   Brief de brainstorm consolidado: [concepts_brief.md](../../concepts_brief.md)

## Future Improvements

*   **Separação neural parcial com *overlap-add***: para gravações ao vivo longas com `> 30 s` de silêncio morto nas pontas, pular a faixa morta antes do BS-RoFormer/Demucs e separar apenas fatias extras se o usuário expandir manualmente fora do cushion.
*   **Cache de corpo *warped* para projetos multi-região**: evitar re-executar RubberBand R3 em ajustes de trim/anúncio quando `regions` não mudou (custo de disco ~60–150 MB por projeto multi-região).
*   **Alças interativas na mini-waveform / timeline**: permitir arrastar diretamente os marcadores de início/fim no `TrimPanel` (mantendo aplicação explícita via botão `Aplicar`).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `engine/maestro_engine/audio_io.py` (Modify)
*   **Type / Scope**: Python audio I/O utility.
*   **Proposed Changes**: Adicionar `apply_fade_in(audio, fade_samples)` e `apply_fade_out(audio, fade_samples)` usando curva *raised-cosine* (`0.5 * (1 ± cos)`) sem alocações desnecessárias, reutilizando nos stems, no *pickup* e na cauda final.

#### 2. `engine/maestro_engine/audio_trimmer.py` (Create)
*   **Type / Scope**: Python DSP module (zero dependência de `TempoRegion`, `ClickSettings` ou `RegenciaSettings`).
*   **Proposed Changes**:
    *   `detect_conservative_trim_bounds(full_audio, sr) -> TrimAnalysis`: HPF `45 Hz` (só análise), RMS `20 ms` / hop `10 ms`, `max(rms_L, rms_R)`, *noise floor* por borda com teto `-45 dBFS`, silêncio digital `-70 dBFS`, sustentação de `50 ms` (início) e `400 ms` (fim), pre-pad `150 ms`, post-pad `350 ms`, *bailout* seguro (`< 2,0 s` sobrevivente, `> 90%` removido ou `p90 - floor < 10 dB`).
    *   `resolve_effective_trim(analysis, settings, source_num_samples, first_beat_orig_sample) -> Tuple[int, int]`: respeita `enabled`/`mode`, trava `start_sample <= first_beat_orig_sample` (`OQ1 = A`) e garante `start_sample < end_sample <= source_num_samples`.
    *   `compute_source_peaks_db(full_audio, num_bins=800, floor_db=-72.0) -> List[float]`: envelope estéreo comprimido em dB normalizado `[0..1]`.
    *   `detect_tail_click_stop_sample(quantized_stems, bar_start_times_quant, regions, lead_in_samples, total_target_samples, sr) -> int`: varredura estritamente de trás para frente no mix dos 6 stems usando energia/fluxo de transiente encaixado no tempo exato da grade.

#### 3. `engine/maestro_engine/lead_in_planner.py` (Create)
*   **Type / Scope**: Python pure planning module.
*   **Proposed Changes**:
    *   Dataclass `LeadInPlan(count_in_bars_config, announcement_active, announcement_text, announcement_sec, announcement_engine, reused_bars, extra_announcement_bars, total_lead_in_bars, lead_in_samples, announcement_window_sec, count_in_start_sample, warnings)`.
    *   `plan_lead_in(click_settings, regencia_settings, first_reg, sr, measure_tts_fn) -> LeadInPlan`: implementa a regra exata de `OQ2 = C` para todas as combinações de `(count_in_bars, include_count_in, announce_track_name)`, aplica teto `MAX_EXTRA_BARS = 4`, bloqueia `beep_fallback` como anúncio (com warning) e registra aviso quando `espeak-ng` offline for usado.

#### 4. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Pydantic schema & migrations.
*   **Proposed Changes**:
    *   Criar `TrimSettings` e `TrimAnalysis`.
    *   Estender `ClickSettings` (`stop_before_tail`, `manual_stop_bar`, `manual_stop_beat`), `RegenciaSettings` (`announce_track_name=False`, `track_name_text=""` máx. `80` chars) e `ProcessingConfig` (`trim: TrimSettings`).
    *   Estender `ProjectMap` (`schema_version=3`, `trim_analysis`, `source_peaks_db`, `announcement_bars`, `reused_announcement_bars`, `extra_announcement_bars`, `lead_in_bars`, `total_num_samples`, `click_stop_sample`, `announcement_duration_sec`) e `ProcessingTelemetry` (campos de diagnóstico de trim, piso dBFS, fade, parada do click e anúncio).
    *   Atualizar `migrate_project_map()` para migração *no-op* segura de `v1`/`v2` → `v3` (`trim.enabled=False`, `announce_track_name=False`, `stop_before_tail=False` em projetos legados).

#### 5. `engine/maestro_engine/tempo_quantizer.py` (Modify)
*   **Type / Scope**: Python tempo analysis & warping module.
*   **Proposed Changes**:
    *   `analyze_tempo_regions(..., analysis_window_samples=None)`: executa detecção no slice `[start:end]` e soma `+trim_start_sec` de volta em `beat_times_orig` e `regions[*].start_time_orig/end_time_orig`.
    *   `project_orig_to_quant_samples(orig_sample, origin_sample, timemap_pairs, bypass, final_ratio) -> int`: projeção linear por partes da cauda sem distorcer o último par de `timemap_pairs`.
    *   `quantize_stems(..., lead_in_samples, trim_start_sample, trim_end_sample, total_target_samples, tail_fade_out_ms)`: clampa o *pickup* em `[max(trim_start_sample, origin_sample - lead_in_samples), origin_sample]` com fade-in curto se `trim_start_sample > 0`, fatia/preenche até o inteiro único `total_target_samples` e aplica *fade-out raised-cosine* idêntico nos 6 stems somente quando `trim_end_sample < source_num_samples`.

#### 6. `engine/maestro_engine/click_generator.py` (Modify)
*   **Type / Scope**: Python click synthesis module.
*   **Proposed Changes**: aceitar `total_target_samples: int`, `lead_in_bars: int` e `click_stop_sample: Optional[int]`. Manter Click contínuo desde `t = 0` por todo o pré-roll (`lead_in_bars`) e zerar amostras estritamente após `click_stop_sample` até `total_target_samples`.

#### 7. `engine/maestro_engine/regencia_generator.py` (Modify)
*   **Type / Scope**: Python TTS synthesis & cue placement module.
*   **Proposed Changes**:
    *   Retornar proveniência opcional `(audio, engine_used, duration_sec)` em helper dedicado sem quebrar `synthesize_cue_phrase()`.
    *   `generate_regencia_track(..., lead_in_plan, total_target_samples)`: posicionar o anúncio em `t = 0.05 s` (apenas quando `announcement_active`), posicionar contagem falada no último compasso do pré-roll quando `include_count_in and count_in_bars >= 1`, remover o atalho `t_speak = 0.05` para cues do Compasso 1 (permitir apenas no intervalo livre pós-anúncio e pré-contagem), ignorar cues cujo `time_quant >= total_target_samples / sr` (sem removê-los de `project.cues`) e garantir comprimento exato `total_target_samples`.

#### 8. `engine/maestro_engine/pipeline.py` (Modify)
*   **Type / Scope**: Python orchestration pipeline.
*   **Proposed Changes**:
    *   Unificar renderização pós-`raw_stems` em `_render_tracks_to_dir()` com staging irmão, `_swap_dir_atomic()`, cálculo de `linked_gain` pós-trim e asserção explícita de `0` samples de diferença entre os 8 WAVs.
    *   Thread uniforme de `TrimSettings`, `TrimAnalysis`, `source_peaks_db`, `LeadInPlan` e `click_stop_sample` nos 5 entrypoints existentes (`run_full_pipeline`, `rerender_regions_and_quantization`, `reseparate_project`, `reanalyze_project_from_raw_stems`, `rerender_guides_only`).
    *   Adicionar `rerender_trim_and_lead_in(project_id, trim_settings, ...)`: backfill lazy de `source_num_samples` em projetos `v1`, clamp `OQ1 = A`, zero chamada ao separador neural, preservação integral de `regions` e `cues`.
    *   Fazer `rerender_guides_only()` escalar automaticamente para `_render_tracks_to_dir()` sempre que `LeadInPlan.lead_in_samples` ou `total_num_samples` diferir do projeto salvo.
    *   Registrar logs estruturados (`project_id`, operação, limites de trim, `lead_in_bars`, `total_num_samples`, `click_stop_sample`, tempo).

#### 9. `engine/maestro_engine/exporter.py` (Modify)
*   **Type / Scope**: Python multitrack exporter.
*   **Proposed Changes**: remover `source_peaks_db` de `mapa_vs.json` (mantendo apenas telemetria) e validar paridade exata em frames de todos os WAVs exportados (44,1 kHz e 48 kHz).

#### 10. `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: FastAPI server & concurrency guard.
*   **Proposed Changes**: adicionar `PROJECT_LOCKS: Dict[str, threading.Lock]` adquirido em todas as mutações síncronas (`PUT /regions`, `PUT /cues`, `PUT /click`, `PUT /trim`, `POST /reanalyze`, `DELETE`) junto de `_ensure_project_not_busy()`. Adicionar `PUT /api/projects/{project_id}/trim`. Reutilizar `POST /api/voice/preview` para preview do anúncio.

#### 11. `frontend/src/types.ts` e `frontend/src/api.ts` (Modify)
*   **Type / Scope**: TypeScript API types & client.
*   **Proposed Changes**: espelhar `TrimSettings`, `TrimAnalysis`, novos campos de `ClickSettings`, `RegenciaSettings`, `ProjectMap` e `ProcessingTelemetry`; adicionar `updateTrim(projectId, trim)`.

#### 12. `frontend/src/audio/MultitrackAudioEngine.ts` (Modify)
*   **Type / Scope**: Web Audio multitrack engine.
*   **Proposed Changes**: permitir que `reloadSingleTrack()` atualize `durationSec` corretamente quando o arquivo encolhe (ou priorizar recarga completa em mudanças de duração) e limpar o mapa de `AudioBuffer`s anteriores antes de decodificar novos em `loadProjectTracks()`.

#### 13. `frontend/src/components/TrimPanel.tsx` (Create)
*   **Type / Scope**: React UI component (`OQ3 = A`).
*   **Proposed Changes**: mini-waveform SVG de `source_peaks_db` com sombreamento dos trechos cortados, marcador `Auto` e linha do Compasso 1 (`Limite do início`), campos numéricos (`Início (s)`, `Fim (s)`, `Fade-out (ms)`), controle de `Parada do Click` (`Auto antes da cauda` / `Compasso:Tempo` / `Até o fim`), botões `Auto`, `Original` e `Aplicar`, e aviso de recálculo leve (sem re-separar stems). Fallback gracioso se `source_peaks_db` estiver vazio.

#### 14. `frontend/src/components/CueInspector.tsx`, `ExportInspector.tsx` e `ImportModal.tsx` (Modify)
*   **Type / Scope**: React UI inspector/modal components.
*   **Proposed Changes**:
    *   `CueInspector.tsx`: toggle `Anunciar nome da música` (desabilitado e vazio por padrão), input de texto (`<= 80` chars), botão `Ouvir` (`/api/voice/preview`), leitura do orçamento (`Reaproveita X · Adiciona Y · Pré-roll Z comp.`).
    *   `ExportInspector.tsx`: integrar `TrimPanel`, desbloquear `count_in_bars` `0..4`, mostrar resumo pré-exportação (pré-roll total, parada do click, duração uniforme).
    *   `ImportModal.tsx`: desbloquear `count_in_bars` `0..4` e incluir defaults de `trim`, `announce_track_name: false` e `track_name_text: ""`.

#### 15. `frontend/src/components/TopTransportBar.tsx`, `TimelineWorkspace.tsx` e `App.tsx` (Modify)
*   **Type / Scope**: React Studio shell & timeline.
*   **Proposed Changes**:
    *   `TopTransportBar.tsx` + `App.tsx` (`currentBarBeat`): contagem por compasso durante pré-roll (`-2:1 .. -1:4`, depois `001:1`).
    *   `TimelineWorkspace.tsx`: linhas de compasso no pré-roll, rótulos `Anúncio` / `Contagem`, faixa de *fade-out* final e marcador `Click para aqui`.
    *   `App.tsx`: adicionar `trimDirty` e `clickDirty` ao guard de rascunhos não salvos; implementar `handleApplyTrim`; disparar `openProjectIntoStudio(updated, Date.now(), true)` sempre que `lead_in_duration_sec` ou `total_duration_sec` mudar (inclusive em `handleApplyRegencia` e `handleApplyQuantization`).

#### 16. `engine/tests/test_trim_and_lead_in.py` (Create) e `engine/tests/test_pipeline.py` (Modify)
*   **Type / Scope**: Backend pytest suite.
*   **Proposed Changes**: cobrir fixtures sintéticas de silêncio digital/hiss/fade-in suave/reverb tail/final seco/arquivo todo silencioso, imutabilidade SHA-256 de `source.*` e `raw_stems/`, clamping do *pickup*, `OQ1 = A`, todas as 5 combinações de `OQ2 = C` (incluindo anti-bip e `espeak-ng`), parada antecipada do click, paridade exata `0` samples em estúdio e exportação 44,1/48 kHz, preservação de regiões/cues sem chamar separação neural, migração `v1`/`v2` → `v3` *no-op* e rollback atômico em falha simulada.

### Verification Plan

*   **Backend Tests**: `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_pipeline.py engine/tests/test_separation_pipeline.py engine/tests/test_trim_and_lead_in.py` — todos devem passar com asserção de **`0` samples** de diferença entre os 8 WAVs do estúdio e os WAVs exportados (44,1 kHz e 48 kHz).
*   **Frontend Typecheck & Build**: `npm --prefix frontend run build` (`tsc -b && vite build`) sem erros.
*   **Manual / E2E (UI)**:
    *   Validar mini-waveform dB no `TrimPanel` com uma faixa contendo silêncio/ruído inicial e cauda de reverb (recuperar 0,5 s no início, encurtar 1 s no fim, testar `Auto` e `Original`).
    *   Habilitar anúncio da faixa com `count_in_bars = 1` e `count_in_bars = 2`, checar `Ouvir`, checar reaproveitamento de compasso e ausência de colisão com contagem falada e Compasso 1.
    *   Confirmar que o LCD exibe `-2:1 .. -1:4` e que o `TimelineWorkspace` mostra as divisões `Anúncio` / `Contagem` e a parada do Click antes da cauda.

--------------------------------------------------------------------------------

*Drafted with EGM*


