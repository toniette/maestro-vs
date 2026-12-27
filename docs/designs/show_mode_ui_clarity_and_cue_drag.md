# Show Mode (Controle de Show ao Vivo), Interface Sem Jargão Técnico e Cues Arrastáveis na Grade

*   **Author:** toniettebusinessgroup
*   **Status:** Proposed
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

Este documento especifica três evoluções coordenadas para transformar o MaestroVS em uma ferramenta segura para ensaio e palco ao vivo, preservando intactas as invariantes de áudio e armazenamento de [sota_stem_separation_pipeline.md](./sota_stem_separation_pipeline.md) e [auto_trim_and_lead_in.md](./auto_trim_and_lead_in.md):

1. **Show Mode (mudança visual mínima sobre o estúdio)**: alterna entre o modo **Estúdio** (edição) e o **Modo Show** (palco), mantendo o visual familiar de transporte, timeline e canais, mas ocultando controles de edição, travando cliques acidentais e substituindo o inspetor direito por um painel persistente de **Planos de Show (Repertórios)** salvo em disco (múltiplos planos criáveis/duplicáveis/renomeáveis, músicas ordenáveis, divisores de bloco/pausa, tom, BPM, anotações de palco, mixagem padrão do show com override por música e parada automática ao fim da faixa aguardando Play manual).
2. **Interface 100% livre de jargão técnico**: remove toda menção a tecnologias, modelos, bibliotecas, caminhos internos e métricas de baixo nível da UI visível (tanto nos componentes React quanto nas strings enviadas pelo backend), mantendo os enums internos e a telemetria de `project.json` inalterados.
3. **Cues arrastáveis no Mapa de Regência**: permite arrastar os avisos horizontalmente na faixa de Regência apenas no modo Estúdio (travado no Modo Show), com *snap* padrão de **1 tempo inteiro** na grade mesmo em músicas multi-BPM/multi-compasso, mantendo rascunho pendente até o salvamento explícito.

## The Problem

A auditoria do código atual (`frontend/src/` e `engine/maestro_engine/`) identificou cinco barreiras concretas para uso em palco e para usabilidade não-técnica:

1. **Ausência de controle de repertório e persistência de mixagem**: hoje `mixStates` vive apenas em memória (`App.tsx`) e zera ao trocar de música ou recarregar o app. Não há entidade de Plano de Show em disco, e `electron/main.js` define `MAESTRO_PROJECTS_DIR` dentro de `userData/projects` (enquanto `process.resourcesPath/engine` é somente leitura no app empacotado e `list_projects()` varre `PROJECTS_BASE_DIR`).
2. **Riscos reais de falha ao vivo no motor Web Audio e no transporte**:
   - `MultitrackAudioEngine.startLoopTicker()` detecta o fim da música apenas dentro de `requestAnimationFrame` e chama `this.stop()` (indistinguível de um Stop manual). Quando a janela fica em segundo plano no palco, o Chromium congela o `rAF` e a transição para preparar a próxima música não acontece.
   - `loadProjectTracks()` não tem `AbortController` nem token de geração contra trocas rápidas, silencia falhas de download (`if (!res.ok) return;`) e sofre de um bug de closure em `App.tsx` (`targetMix` atribuído dentro do updater de `setMixStates`).
   - Cada música estéreo de 8 faixas em 44,1 kHz decodificada em `AudioBuffer` Float32 ocupa **~680–850 MB** de RAM; pré-carregar várias músicas com `Promise.all` causa risco de OOM e travamentos.
   - A tecla `Espaço` não ignora `e.repeat` nem protege botões/sliders focados, o `loopRegion` permanece armado se o usuário vier do Estúdio e a timeline não acompanha o playhead automaticamente.
3. **Vazamento de jargão técnico em duas camadas**: termos como `BS-RoFormer`, `Demucs`, `RubberBand R3`, `Librosa`, `fast_dsp`, `SOTA`, `espeak-ng`, `raw_stems/`, `drift ms`, `CPU`, `CUDA`, `motor Python`, `buffers de áudio` e linhas cruas de `tqdm` aparecem em 9 componentes React **e** em strings retornadas por `regencia_generator.py`, `server.py`, `pipeline.py`, `separation_backends.py` e `separation_worker.py`. Além disso, `_infer_sub_stage()` em `server.py` classifica etapas por palavras-chave em texto livre, quebrando se as strings forem alteradas sem enviar `sub_stage` explícito.
4. **Edição rígida do Mapa de Regência e dessincronia em rascunho**: mover um aviso exige digitar compasso e tempo no inspetor; `CueInspector` cria avisos com `time_quant: 0` e não recalcula posições ao editar compasso/tempo até salvar; e `laidOutCues` reordena 3 linhas verticais a cada render, gerando salto vertical se o estado global mudar durante um arraste.
5. **Rascunhos perdidos e `App.tsx` sobrecarregado**: `App.tsx` já soma 849 linhas e 4 flags de rascunho (`regionsDirty`, `cuesDirty`, `clickDirty`, `trimDirty`) descartadas silenciosamente na troca de música.

## Goals

*   **G1 — Modo Show familiar e seguro para palco**: alternar com mudança visual mínima sobre o Estúdio, ocultando inspetores/botões de edição, travando alterações acidentais, garantindo auto-follow do playhead, protegendo atalhos de teclado (`Espaço`, `ArrowUp`/`ArrowDown`) e gerenciando Planos de Show persistidos em disco (`MAESTRO_SHOWS_DIR`, `schema_version = 1`, escrita atômica).
*   **G2 — Transição previsível entre músicas**: detectar fim natural da faixa via `AudioBufferSourceNode.onended` (imune ao congelamento de `rAF`), parar o áudio, pular divisores e músicas indisponíveis, preparar a próxima música válida em `00:00.0` com o mix resolvido e aguardar **Play manual**.
*   **G3 — Mixagem por Show com Override por Música**: manter uma configuração padrão de mixagem no Plano de Show (sem persistir `solo` transitório) com overrides por item do repertório (permitindo a mesma música aparecer mais de uma vez com notas/mix próprios) e botão de restauração em 1 clique.
*   **G4 — Zero Jargão Técnico na UI**: centralizar 100% dos rótulos visíveis em PT-BR musical em `frontend/src/uiLabels.ts`, enviar `sub_stage` explícito do backend (sem depender de substring matching), limpar nomes de vozes/erros visíveis e validar automaticamente via teste estático que nenhum termo proibido permanece na interface.
*   **G5 — Cues Arrastáveis com Snap de 1 Tempo Inteiro**: arrastar avisos horizontalmente no Mapa de Regência (somente no Estúdio, via Pointer Events nativos sem novas dependências npm) com *snap* preciso em múltiplas regiões de BPM/fórmula de compasso, sem pulos de linha durante o arraste, atualizando rascunho (`cuesDirty = true`) até o usuário salvar.
*   **G6 — Retrocompatibilidade e Confiabilidade**: manter `ProjectMap` (`schema_version = 3`), enums internos e `raw_stems/` inalterados; lidar sem crash com músicas removidas de Planos de Show; bloquear troca de modo/projeto quando houver rascunhos não salvos no Estúdio.

## Non-Goals

*   **NG1 — Reescrever um player separado para o Modo Show**: reutilizar `TopTransportBar`, `TimelineWorkspace`, `TrackHeader` e `MultitrackAudioEngine`.
*   **NG2 — Pré-carregar o repertório inteiro em RAM**: teto rígido de no máximo 2 músicas decodificadas (`ativa` + opcionalmente `próxima`), nunca cache ilimitado.
*   **NG3 — Auto-play / medley / crossfade entre músicas**: sempre parar ao final da faixa e aguardar Play manual.
*   **NG4 — Painel/gaveta de "Detalhes técnicos" na interface**: excluído por decisão explícita do autor (*"remover tudo"*); logs do servidor e `project.json` seguem disponíveis para diagnóstico fora da UI.
*   **NG5 — Mapeamento MIDI, DMX/OSC ou roteamento ASIO multi-saída além do L/R**.
*   **NG6 — Bibliotecas externas de drag-and-drop ou i18n** (`@dnd-kit`, `react-dnd`, `react-i18next`) e seleção múltipla / seletor de grade no arraste de cues na v1.

## Open Questions

Todas as decisões arquiteturais iniciais (`OQ1`, `OQ2`, `OQ3`) foram resolvidas pelo autor e incorporadas ao *Technical Plan* abaixo:

*   **OQ1 = Opção A (Travada)**: *override* granular por campo (`Partial<TrackMixState>`) com auto-save em *debounce* de `500 ms` (flush na troca de música/modo; `solo` nunca persistido).
*   **OQ2 = Opção A (Travada)**: *Live-Guard* estrito enquanto toca no Modo Show (seek travado na timeline, clicar outra música marca como *"Próxima"*, `Solo` oculto/travado durante playback, `Espaço` protegido contra `e.repeat` e botões focados).
*   **OQ3 = Opção A (Travada)**: 1 slot sequencial de pré-carregamento em segundo plano (`ativa` + `próxima` decodificada 1 faixa por vez com `AbortController`, teto de RAM e invalidação após edições no Estúdio).

## Critical User Journeys (CUJs)

### CUJ 1: Montar, Salvar e Duplicar um Plano de Show
*   **Given**: Usuário possui 4 músicas processadas no MaestroVS e está no modo Estúdio sem alterações pendentes.
*   **When**: Alterna para **Modo Show**, cria o plano `"Sábado · Bar Central"`, adiciona músicas, insere um divisor `"Bloco 2"`, define tom/anotações, ajusta o mix padrão (voz/bateria/baixo mutados, Guia em E / VS em D), ajusta o volume do teclado só na música 3 e duplica o plano para outro evento.
*   **Then**: O plano é salvo atomicamente em `MAESTRO_SHOWS_DIR` (`shows/<show_id>.json`), sobrevive a reinícios do app, a duplicação gera IDs independentes e nenhuma alteração vaza para `project.json` das músicas.

### CUJ 2: Execução ao Vivo com Parada Automática e Música Removida
*   **Given**: Plano de Show ativo com música 1 tocando, seguida por divisor `"Pausa"`, uma música cujo projeto foi deletado no Estúdio e música 2 válida.
*   **When**: Música 1 chega ao final (mesmo com a janela minimizada/sem foco).
*   **Then**: O player para no final da música 1, ignora o divisor (exibindo o aviso `"Pausa"`), sinaliza a música ausente como `"Música indisponível"`, carrega automaticamente a música 2 em `00:00.0` com o mix resolvido (padrão do show + override da música 2) e aguarda **Play manual**.

### CUJ 3: Uso sem Jargão Técnico por Músico / Diretor Musical
*   **Given**: Usuário importa uma música nova, acompanha o progresso, revisa regiões e configura regência/exportação.
*   **When**: Percorre todas as telas e modais da aplicação (incluindo erros e cancelamentos).
*   **Then**: Nenhum termo técnico (`BS-RoFormer`, `Demucs`, `RubberBand`, `Librosa`, `DSP`, `SOTA`, `espeak-ng`, `raw_stems`, `drift ms`, `CPU`, `motor Python`, `tqdm`, `bypass`) aparece na interface — apenas linguagem musical direta em PT-BR.

### CUJ 4: Reposicionar Aviso de Regência Arrastando na Grade
*   **Given**: Usuário está no modo Estúdio com regiões aplicadas (`regionsDirty = false`).
*   **When**: Arrasta horizontalmente um aviso no Mapa de Regência (inclusive cruzando uma mudança de BPM de `4/4` para `3/4` ou `6/8`) e solta.
*   **Then**: O aviso trava em **1 tempo inteiro** da grade com guia vertical e etiqueta `Compasso X · Tempo Y`, sem pular de linha durante o arraste; ao soltar, a posição e a linha de antecipação da voz são atualizadas no rascunho e o botão de salvar destaca pendência (`cuesDirty = true`) sem regenerar o áudio até o usuário clicar em salvar. No Modo Show, o arraste fica completamente desabilitado.

## Technical Plan (Architecture)

### 1. Arquitetura Geral e Separação de Responsabilidades

O `App.tsx` atua como *shell* fino com `appMode: "studio" | "show"`, reutilizando uma única instância de `MultitrackAudioEngine`, `TopTransportBar` e `TimelineWorkspace` (recebendo `mode: "studio" | "show"` em vez de dezenas de props booleanas).

```text
┌────────────────────────────────────────────────────────────────────────┐
│ App.tsx  (mode: "studio" | "show" · guard de rascunhos não salvos)     │
├────────────────────────────────────────┬───────────────────────────────┤
│ TopTransportBar (mode)                 │ Painel Direito (344 px)       │
│  - Toggle Estúdio ↔ Modo Show          │  - Studio: Regiões / Regência │
│  - Transporte + LCD (Play/Stop/Próx.)  │            / Click & Exportar │
│  - Oculta Nova Música / Re-separar /   │  - Show: ShowSetlistPanel     │
│    Exportar / Loop no Modo Show        │    (useShowMode hook)         │
├────────────────────────────────────────┴───────────────────────────────┤
│ TimelineWorkspace (mode)                                               │
│  - Studio: click-seek + Pointer Events drag nos cues (snap 1 tempo)    │
│  - Show: Live-Guard (OQ2=A), auto-follow playhead, sem edição/Solo     │
└───────────────┬────────────────────────────────────────┬───────────────┘
                │                                        │
                ▼                                        ▼
  MultitrackAudioEngine.ts                     engine/maestro_engine/
  - onPlaybackEnded via source.onended         - show_plans.py (MAESTRO_SHOWS_DIR)
  - 2 slots (active + 1 sequential preload)    - REST /api/shows (lock + atomic)
  - AbortController + loadGen + RAM cap        - sub_stage explícito (sem regex)
  - invalidateCache(projectId)                 - ProjectMap v3 inalterado
                │
                ▼
  frontend/src/uiLabels.ts  (100% PT-BR musical · zero jargão técnico)
  frontend/src/utils/timelineGrid.ts  (bar:beat ↔ quantTime · snap 1 tempo)
```

### 2. Planos de Show, Persistência e API (`engine/maestro_engine/show_plans.py` + `server.py`)

*   **Diretório isolado (compatível com Electron empacotado)**:
    *   `SHOWS_BASE_DIR = Path(os.environ.get("MAESTRO_SHOWS_DIR", str(PROJECTS_BASE_DIR.parent / "shows")))`
    *   Um arquivo JSON por plano (`<SHOWS_BASE_DIR>/<show_id>.json`), escrito via arquivo temporário irmão + `os.replace`, protegido por `SHOW_LOCKS[show_id]` em `server.py`.
    *   `list_projects()` nunca enxerga `shows/`, mantendo `ProjectMap` (`schema_version = 3`) 100% desacoplado.
*   **Schema Pydantic (`schema_version = 1` + `migrate_show_plan()`)**:
    *   `PartialTrackMixOverride`: `volume?: float`, `pan?: float`, `muted?: bool` (**sem `solo`** — `solo` é estritamente transitório e limpo ao trocar de música).
    *   `ShowSongItem`: `id: str` (`item_<8-hex>`), `type: "song"`, `project_id: str`, `cached_title: str`, `key: Optional[str]` (máx. `16` chars), `notes: str` (máx. `500` chars), `mix_overrides: Dict[str, PartialTrackMixOverride]`.
    *   `ShowDividerItem`: `id: str`, `type: "divider"`, `divider_kind: "section" | "break"`, `label: str` (máx. `80` chars), `notes: str`.
    *   `ShowPlan`: `schema_version: 1`, `show_id: str` (validado `^[a-zA-Z0-9_-]+$`), `name: str` (1..80 chars), `created_at: str`, `updated_at: str`, `master_volume: float = 0.9`, `default_mix: Dict[str, TrackMixState]` (sem `solo` persistido), `items: List[ShowSongItem | ShowDividerItem]`.
    *   *Nota*: BPM e duração são lidos dinamicamente de `projects[]` (nunca ficam obsoletos após re-alinhamento no Estúdio). `cached_title` garante exibição amigável se o projeto for excluído.
*   **Resolução de Mixagem Granular (`OQ1 = A`)**:
    *   Função pura `resolveShowTrackMix(projectTracks, showDefaultMix, itemOverrides)` (executada de forma **síncrona** antes de `loadProjectTracks()`, eliminando o bug de closure de `App.tsx:135-145`):
        `resolved[id] = { volume, pan, muted, solo: false }` mesclando `projectDefault -> show.default_mix[id] -> item.mix_overrides[id]`.
    *   Escopo seguro no Modo Show: mexer em fader/mute/pan de uma música grava apenas em `item.mix_overrides` (com indicador visual sutil na faixa modificada e botão *"Voltar ao padrão do show"*); alternar para o escopo explícito *"Padrão do Show"* (ou clicar *"Aplicar ao show"*) edita `show.default_mix`.
    *   Persistência com **debounce de `500 ms`** (`PUT /api/shows/{show_id}`), com *flush* imediato ao trocar de música, sair do Modo Show ou fechar a janela.
*   **Endpoints REST**:
    *   `GET /api/shows` (ordenados por `updated_at` desc)
    *   `POST /api/shows` → `201 ShowPlan`
    *   `GET /api/shows/{show_id}` → `200` / `404`
    *   `PUT /api/shows/{show_id}` → `200` / `404` / `422`
    *   `POST /api/shows/{show_id}/duplicate` (novos `show_id` e `item.id`s) → `201 ShowPlan`
    *   `DELETE /api/shows/{show_id}` → `200` / `404`
*   **Resiliência a músicas removidas**: `DELETE /api/projects/{id}` não altera planos salvos; o frontend cruza `item.project_id` com `projects[]`, marca ausentes como *"Música indisponível"*, desabilita Play nesses itens e permite remover ou substituir (mantendo `key`, `notes` e `mix_overrides`). O avanço automático e o pré-carregamento sempre pulam divisores e músicas indisponíveis.

### 3. Motor de Áudio, Transição ao Fim da Faixa e Pré-Carregamento (`MultitrackAudioEngine.ts`)

*   **Fim natural imune ao congelamento de `rAF`**:
    *   Anexa `source.onended` ao `AudioBufferSourceNode` da faixa mais longa, protegido por `playbackGen` monotônico (incrementado em `play`, `pause`, `stop`, `seek` e wrap de loop).
    *   Emite `onPlaybackEnded?: () => void` **exclusivamente** no término natural (separado de `onTimeUpdate`).
    *   No Modo Show, `onPlaybackEnded`: para o áudio → busca próxima música válida após o item atual (pulando divisores e exibindo o rótulo do último divisor atravessado) → ativa o slot pré-carregado (ou carrega sob demanda) em `00:00.0` → aplica o mix resolvido → **aguarda Play manual**. No fim da lista, exibe *"Fim do repertório"*.
    *   Ao entrar no Modo Show, força `loopRegion = false` e monitora `ctx.onstatechange` para alertar caso uma interface de áudio desconecte.
*   **Pré-carregamento de 1 slot sequencial (`OQ3 = A`)**:
    *   Estado interno: `active` (`this.tracks`) + no máximo **1** slot `preloaded: { projectId, versionKey, buffers, durationSec } | null`.
    *   Usa `AbortController` + `loadGen` monotônico para cancelar fetches superados em trocas rápidas e descartar decodificações atrasadas.
    *   Só inicia `preloadNext(projectId, tracks, versionKey)` **após** a música ativa estar pronta, buscando e decodificando **1 faixa por vez** (evitando picos de `~500 MB` de `ArrayBuffer` e engasgos de áudio durante playback).
    *   Teto de segurança de memória (`MAX_PRELOAD_TOTAL_BYTES = 1.6 GB`): se `activeBytes + nextEstimatedBytes` exceder o teto, pula o pré-carregamento em segundo plano e carrega na transição.
    *   `activatePreloaded(projectId, versionKey, mixStates): boolean` promove os buffers em `O(1)` (~0 ms) e imediatamente limpa referências da música anterior (`source.buffer = null` + `disconnect()`).
    *   `invalidateCache(projectId)` é chamado sempre que o Estúdio salva regiões, cues, click, trim ou conclui re-separação.
    *   Falha de download de qualquer faixa individual gera erro explícito (remove o `if (!res.ok) return;` silencioso).
*   **Teclado e *Live-Guard* (`OQ2 = A`)**:
    *   Enquanto `mode === "show"` e `isPlaying === true`: clique simples na timeline não faz `seek`; clicar em outra música define `queuedNextItemId` (destacada como *"Próxima"* sem cortar o áudio atual); `Solo` fica oculto/travado; botões de transporte/lista dão `blur()` após clique.
    *   `Espaço`: ignora `e.repeat`, não dispara duplo-clique se um `<button>`/`<input type="range">` estiver focado e aplica debounce de `150 ms`.
    *   `ArrowUp` / `ArrowDown` no Modo Show navegam a lista de músicas (sem alterar faders).
    *   Auto-follow do playhead em `TimelineWorkspace`: mantém a linha do tempo rolando suavemente para acompanhar a reprodução no palco.
*   **Guard de rascunhos e transições**:
    *   Trocar de `Estúdio → Modo Show` ou trocar de projeto no Estúdio com `regionsDirty || cuesDirty || clickDirty || trimDirty` abre modal explícito (`Salvar tudo e continuar` [em sequência: `trim → regions → click → cues`] / `Descartar alterações` / `Cancelar`).
    *   Troca de modo fica bloqueada enquanto houver `isSaving*`, `isExporting` ou `activeJob` em andamento.
    *   Ao sair do Modo Show para o Estúdio, restaura a mixagem de trabalho do Estúdio (mutes de show nunca contaminam exportação WAV do Estúdio).

### 4. Desjargonização 100% da UI (`frontend/src/uiLabels.ts` + backend `sub_stage` explícito)

*   **Dicionário único sem dependências (`frontend/src/uiLabels.ts`)**:
    *   Mapeia enums internos (`SeparationEngine`, `quantization_mode`, `sub_stage`, `voice.id`, categorias de aviso, status e códigos de erro) para rótulos musicais em PT-BR:
        *   `bs_roformer_cascade` → `"Qualidade de Estúdio"`
        *   `bs_roformer_sw` → `"Alta Qualidade"`
        *   `htdemucs_6s` → `"Padrão (6 instrumentos)"`
        *   `htdemucs` → `"Padrão (4 instrumentos)"`
        *   `fast_dsp` → `"Prévia Rápida"`
        *   `bypass_identity` → `"Tempo original preservado"`
        *   `rubberband_r3` / `librosa_fallback` → `"Alinhado ao andamento"`
        *   `downloading_model` → `"Baixando recursos iniciais"`
        *   `loading_model` → `"Preparando análise"`
        *   `separating` → `"Separando instrumentos"`
        *   `quantizing` → `"Ajustando andamento"`
        *   `rendering_guides` → `"Gerando Click e Regência"`
        *   Vocabulário padrão: `STEM` → `"FAIXA"` / `"INSTRUMENTO"`, `Cues` → `"Avisos"`, `Pan L/R` → `"E/D"` (`E` / `C` / `D`), `Pré-roll` → `"Contagem Inicial"`, `Fade-out` → `"Final suave"`, `Click para` → `"Fim do Click"`.
    *   Termos permitidos de domínio musical: `BPM`, `Click`, `VS`, `WAV`, `Solo`, `Mute`, `Tom`, `Compasso`, `Tempo`, `Regência`, `E/D`.
    *   Termos proibidos em texto visível ao usuário (validados por teste estático `dejargon.test.ts`): `BS-RoFormer`, `RoFormer`, `Demucs`, `RubberBand`, `Librosa`, `DSP`, `SOTA`, `bypass`, `zero-warp`, `timemap`, `drift`, `raw_stems`, `float 32`, `checkpoint`, `espeak`, `edge-tts`, `Python`, `buffer`, `pipeline`, `CUDA`, `CPU`, `neural`, `tqdm`, `beep fallback`, `pré-roll`, `cue`, `stem`, `quantiz`, `motor `.
*   **Contrato de backend sem regex frágil**:
    *   `server.py`, `pipeline.py`, `separation_backends.py` e `separation_worker.py` passam `sub_stage` estruturado explicitamente (aposentando a heurística de substring em `_infer_sub_stage()`).
    *   `ProcessingView.tsx` exibe apenas textos traduzidos de `sub_stage` e percentual limpo (sem exibir `job.device`, linhas cruas de `tqdm`, nomes `.ckpt`, caminhos de disco ou tracebacks).
    *   `regencia_generator.py` limpa o rótulo visível de `AVAILABLE_VOICES` (mantendo `id` e `engine` intactos).
    *   `api.ts` mapeia erros de rede/HTTP para mensagens amigáveis em PT-BR.

### 5. Arraste de Avisos de Regência com Snap de 1 Tempo (`frontend/src/utils/timelineGrid.ts`)

*   **Matemática pura compartilhada (`timelineGrid.ts`)**:
    *   `barBeatToQuantTime(bar, beat, regions)`: espelha exatamente `tempo_quantizer.py:bar_beat_to_quant_time`. Reutilizado também em `CueInspector.tsx` (corrigindo o bug atual de `time_quant: 0` ao criar/editar avisos).
    *   `quantTimeToSnappedBarBeat(tSec, regions, totalDurationSec)`:
        1. Clampa `tSec` em `[regions[0].start_time_quant, min(lastEnd, totalDurationSec - 0.01))` (impede arrastar para pré-contagem `event_bar < 1` ou além do fim da música).
        2. Localiza a região `reg` que contém `tSec`, calcula `beatDur = 60 / Math.max(30, reg.target_bpm)` e `snapped = Math.round((tSec - reg.start_time_quant) / beatDur)`.
        3. Trata transição entre regiões: se `snapped >= (reg.end_bar - reg.start_bar) * reg.time_signature_num`, encaixa em `(nextReg.start_bar, 1)` (ou clampa no último tempo da última região).
        4. Calcula `event_bar`, `event_beat` (1-indexado), `time_quant` e `speak_time_quant = Math.max(0, time_quant - cue.lead_beats * targetBeatDur)`.
*   **Interação sem pulos de linha (Pointer Events nativos)**:
    *   Habilitado **somente** quando `mode === "studio"` e `!regionsDirty` (se `regionsDirty === true`, bloqueia arraste com tooltip orientando a aplicar regiões antes).
    *   Usa `onPointerDown` + `setPointerCapture` + `canvasX = e.clientX - scrollEl.getBoundingClientRect().left + scrollEl.scrollLeft` + `grabOffsetPx`.
    *   Limiar de `>= 5 px` diferencia clique de seleção vs. arraste (clicar sem arrastar nunca liga `cuesDirty`).
    *   Durante o arraste, mantém o preview em estado local dentro de `TimelineWorkspace`, com a linha vertical (`row 0..2`) **congelada**, desabilitando CSS `transition`, exibindo linha-guia vertical no tempo travado e selo flutuante `Compasso X · Tempo Y`, com `Escape`/`pointercancel` revertendo.
    *   Apenas no `pointerup` (se `event_bar`/`event_beat` mudou), aplica em `draftCues` e marca `cuesDirty = true` — aguardando salvamento explícito pelo usuário.

## Alternatives Considered

### Alternativa A: Persistir Planos de Show em `localStorage` ou dentro de `ProjectMap`
*   **Pros**: zero novos arquivos/endpoints no backend.
*   **Cons**: `localStorage` não acompanha backup de pasta no disco nem sobrevive bem a troca de perfil/porta; embutir estado de show dentro de `ProjectMap` polui o schema de áudio e faz múltiplos shows compartilhando a mesma música se sobrescreverem.
*   **Reason for Rejection**: risco de perda de repertórios e acoplamento indevido entre músicas e shows.

### Alternativa B: Pré-carregar o repertório inteiro em `AudioBuffer`
*   **Pros**: troca instantânea até em saltos fora de ordem.
*   **Cons**: cada música estéreo de 8 faixas em 44,1 kHz decodificada em Float32 usa `~680–850 MB` de RAM; um show de 10–15 músicas ultrapassa `~7–12 GB` e derruba o Electron/Chromium no palco.
*   **Reason for Rejection**: inviável pelo limite de memória do renderer; substituído por 1 slot sequencial (`OQ3 = A`).

### Alternativa C: Carregar a próxima música apenas ao terminar a atual (`OQ3 = B`)
*   **Pros**: zero RAM extra em segundo plano durante o show.
*   **Cons**: introduz `~1–3 s` de espera de leitura/decodificação após o fim da faixa antes de o botão Play ficar pronto.
*   **Reason for Rejection**: Rejected by author (`OQ3 = A`) — 1 slot sequencial entrega transição imediata mantendo teto seguro de memória.

### Alternativa D: Override de mixagem por mapa inteiro ou salvamento manual (`OQ1 = B/C`)
*   **Pros**: implementação ligeiramente mais curta (sem merge parcial ou debounce).
*   **Cons**: mapa inteiro impede propagar ajustes do padrão do show (como pan E/D) a músicas com apenas um volume customizado; salvamento manual cria risco de perder ajustes na passagem de som ao fechar o app.
*   **Reason for Rejection**: Rejected by author (`OQ1 = A`).

### Alternativa E: Modo Show permissivo durante playback (`OQ2 = B`)
*   **Pros**: permite buscar qualquer ponto na timeline ou clicar `Solo` sem parar a faixa.
*   **Cons**: um clique acidental na waveform ou esbarrão em `Solo` (a 4 px de `Mute`) derruba a execução ao vivo.
*   **Reason for Rejection**: Rejected by author (`OQ2 = A`) — *Live-Guard* estrito garante segurança de palco.

### Alternativa F: Bibliotecas de DnD (`@dnd-kit` / `react-dnd`) e i18n (`react-i18next`)
*   **Pros**: abstrações prontas para listas complexas e múltiplos idiomas.
*   **Cons**: o frontend atual possui apenas 3 dependências de runtime (`react`, `react-dom`, `lucide-react`); arraste 1D com *snap* e reordenação de repertório em PT-BR único não justificam novas dependências pesadas.
*   **Reason for Rejection**: YAGNI — Pointer Events nativos e `uiLabels.ts` atendem integralmente com menor manutenção.

### Alternativa G: Gaveta oculta de "Detalhes Técnicos" na UI
*   **Pros**: permitiria consultar erros brutos e modelos sem abrir logs.
*   **Cons**: mantém complexidade e jargão acessíveis na interface voltada ao músico.
*   **Reason for Rejection**: Rejected by author (*"remover tudo"*) — diagnóstico técnico fica restrito aos logs do servidor e ao `project.json`.

### Alternativa H: Salvar e regenerar `regencia.wav` automaticamente ao soltar um aviso arrastado
*   **Pros**: áudio imediatamente atualizado após um único arraste.
*   **Cons**: força chamadas repetidas ao backend e síntese de voz a cada pequeno ajuste ao reorganizar vários avisos.
*   **Reason for Rejection**: Rejected by author (*"Deve aguardar salvamento"*).

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Memória e Estabilidade em Palco**:
    *   Teto de pré-carregamento no renderer: `1` música ativa + `1` próxima (`MAX_PRELOAD_TOTAL_BYTES = 1.6 GB`); decodificação sequencial (1 faixa por vez) em segundo plano para não causar *glitches* no áudio em reprodução.
    *   Detecção de fim de faixa via `AudioBufferSourceNode.onended` (independente de `requestAnimationFrame`).
*   **Durabilidade e Segurança**:
    *   Planos de show gravados atomicamente (`tmp -> os.replace`) sob `SHOW_LOCKS[show_id]`.
    *   Validação estrita de `show_id` (`^[a-zA-Z0-9_-]+$`) bloqueando *path traversal*.
    *   `solo` nunca é persistido em `default_mix` ou `mix_overrides`.
*   **Qualidade de Interface**:
    *   Alvos de toque/clique ampliados para transporte e `Mute` no Modo Show; leitura de alto contraste do aviso atual/próximo, tom e BPM em palco escuro; auto-follow do playhead.
    *   Teste estático `dejargon.test.ts` garantindo zero retorno de jargão técnico proibido na UI.
*   **Compatibilidade**:
    *   `ProjectMap` (`schema_version = 3`), enums internos e arquivos em `raw_stems/` permanecem 100% compatíveis com versões anteriores.

--------------------------------------------------------------------------------

## Additional Resources

*   Separação SOTA e ganho vinculado: [sota_stem_separation_pipeline.md](./sota_stem_separation_pipeline.md)
*   Auto-trim e anúncio de faixa: [auto_trim_and_lead_in.md](./auto_trim_and_lead_in.md)
*   Brief de brainstorm consolidado: [concepts_brief.md](../../concepts_brief.md)

## Future Improvements

*   **Streaming via `AudioWorklet` / HTTP Range**: eliminar completamente a restrição de RAM de `AudioBuffer` decodificados para permitir pré-carregamento instantâneo até em shows muito longos com saltos aleatórios.
*   **Atalhos MIDI / Pedal USB**: mapear pedais externos para `Play/Stop` e `Próxima música` no Modo Show.
*   **Resumo leve em `GET /api/projects?summary=true`**: evitar transferir arrays de waveform de 50–100+ músicas no boot ao montar a biblioteca do Plano de Show.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `engine/maestro_engine/show_plans.py` (Create)
*   **Type / Scope**: Python persistence & schema module para Planos de Show.
*   **Proposed Changes**:
    *   Definir modelos Pydantic `PartialTrackMixOverride` (somente `volume`, `pan`, `muted` — sem `solo`), `ShowTrackMixDefaults`, `ShowSongItem`, `ShowDividerItem`, `ShowItem` (união discriminada por `type`) e `ShowPlan` (`schema_version = 1`, `show_id` validado `^[a-zA-Z0-9_-]+$`).
    *   Implementar `migrate_show_plan(raw)`, `list_show_plans(base_dir)`, `load_show_plan(show_id, base_dir)`, `save_show_plan(plan, base_dir)` (escrita atômica `tmp -> os.replace`), `duplicate_show_plan(show_id, base_dir)` (novos `show_id` e `item.id`s) e `delete_show_plan(show_id, base_dir)`.
    *   Remover `solo` automaticamente ao persistir `default_mix` e `mix_overrides`.

#### 2. `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: FastAPI routes, locks & structured `sub_stage`.
*   **Proposed Changes**:
    *   Adicionar `SHOWS_BASE_DIR = Path(os.environ.get("MAESTRO_SHOWS_DIR", str(PROJECTS_BASE_DIR.parent / "shows")))` e `SHOW_LOCKS: Dict[str, threading.Lock]`.
    *   Expor endpoints REST: `GET /api/shows`, `POST /api/shows`, `GET /api/shows/{show_id}`, `PUT /api/shows/{show_id}`, `POST /api/shows/{show_id}/duplicate`, `DELETE /api/shows/{show_id}`.
    *   Passar `sub_stage` explícito nos callbacks de `_run_pipeline_bg` e `_run_reseparate_bg` (removendo dependência de palavras-chave em `_infer_sub_stage()`).
    *   Substituir mensagens de status/erro expostas em `HTTPException` (`409`) e `stage` por textos amigáveis sem enums/IDs técnicos.

#### 3. `engine/maestro_engine/regencia_generator.py`, `pipeline.py`, `separation_backends.py` e `separation_worker.py` (Modify)
*   **Type / Scope**: Higienização de textos voltados ao usuário (enums, logs e telemetria intactos).
*   **Proposed Changes**:
    *   `regencia_generator.py`: atualizar `AVAILABLE_VOICES[*]["name"]` removendo `"espeak-ng"` e `"MD Clássico"` (mantendo `id` e `engine`).
    *   `pipeline.py` / `separation_backends.py` / `separation_worker.py`: manter logs técnicos e telemetria completos no servidor; enviar `sub_stage` estruturado nos eventos de progresso em vez de nomes `.ckpt`, caminhos de pasta ou linhas cruas de `tqdm` no campo `detail`.

#### 4. `frontend/package.json` (Modify)
*   **Type / Scope**: Test runner setup.
*   **Proposed Changes**: Adicionar `vitest` em `devDependencies` e script `"test": "vitest run"`.

#### 5. `frontend/src/uiLabels.ts` (Create)
*   **Type / Scope**: Dicionário centralizado de linguagem musical PT-BR (zero dependências).
*   **Proposed Changes**: Funções puras `getEngineLabel(engine)`, `getQuantizationLabel(mode)`, `getSubStageLabel(subStage)`, `getVoiceLabel(voiceId, fallback)`, `getFriendlyErrorMessage(err)` e lista exportada `FORBIDDEN_UI_TERMS` para verificação estática.

#### 6. `frontend/src/utils/timelineGrid.ts` (Create)
*   **Type / Scope**: Matemática pura de grade multi-BPM / multi-compasso.
*   **Proposed Changes**:
    *   `barBeatToQuantTime(bar, beat, regions)`: espelha `tempo_quantizer.py:bar_beat_to_quant_time`.
    *   `quantTimeToSnappedBarBeat(tSec, regions, totalDurationSec, leadBeats)`: *snap* de **1 tempo inteiro** com rollover entre regiões, clamping em `[Compasso 1 Tempo 1, totalDurationSec - 0.01)` e cálculo de `speak_time_quant >= 0`.

#### 7. `frontend/src/utils/showMix.ts` (Create)
*   **Type / Scope**: Helpers puros de Plano de Show e mixagem granular (`OQ1 = A`).
*   **Proposed Changes**:
    *   `resolveShowTrackMix(tracks, defaultMix, itemOverrides)`: merge `projectDefault -> show.default_mix -> item.mix_overrides`, sempre com `solo: false`.
    *   `computeTrackOverridePatch(defaultState, nextState)`: gera `Partial<TrackMixState>` mínimo (sem `solo`).
    *   `findNextPlayableSongIndex(items, fromIdx, availableProjectIds)`: pula divisores e músicas ausentes, retornando o próximo índice válido + rótulo do último divisor atravessado (ou `-1` no fim do repertório).

#### 8. `frontend/src/types.ts` e `frontend/src/api.ts` (Modify)
*   **Type / Scope**: Contratos TypeScript e cliente HTTP.
*   **Proposed Changes**:
    *   Espelhar `PartialTrackMixOverride`, `ShowSongItem`, `ShowDividerItem`, `ShowItem`, `ShowPlan` e `AppMode = "studio" | "show"`.
    *   Adicionar `fetchShows`, `createShow`, `updateShow`, `duplicateShow`, `deleteShow` em `api.ts` e sanitizar mensagens de erro HTTP via `uiLabels.ts`.

#### 9. `frontend/src/audio/MultitrackAudioEngine.ts` (Modify)
*   **Type / Scope**: Motor Web Audio com fim confiável e pré-carregamento de 1 slot (`OQ3 = A`).
*   **Proposed Changes**:
    *   Adicionar callback `onPlaybackEnded` disparado via `AudioBufferSourceNode.onended` na faixa de maior duração (protegido por `playbackGen`).
    *   Adicionar `AbortController` + `loadGen` em `loadProjectTracks()` e coletar falhas de download por faixa em vez de ignorar `if (!res.ok) return;`.
    *   Implementar slot único `preloaded`, `preloadNextTrackSet(projectId, tracks, versionKey)` decodificando **1 faixa por vez** com teto `MAX_PRELOAD_TOTAL_BYTES = 1.6 GB`, `activatePreloaded(projectId, versionKey, mixStates)` e `invalidateCache(projectId)`.
    *   Adicionar listener `ctx.onstatechange` para alertar desconexão/suspensão do dispositivo de áudio.

#### 10. `frontend/src/hooks/useShowMode.ts` (Create)
*   **Type / Scope**: Hook controlador de Planos de Show.
*   **Proposed Changes**: Encapsular carregamento/CRUD/duplicação de planos, seleção do item ativo e `queuedNextItemId`, resolução granular de mixagem (`Escopo: Esta Música | Padrão do Show`), auto-save com debounce de `500 ms` + *flush* imediato em troca de música/saída/unload e orquestração de pré-carregamento da próxima música válida.

#### 11. `frontend/src/components/ShowSetlistPanel.tsx` (Create)
*   **Type / Scope**: Painel direito do Modo Show (344 px).
*   **Proposed Changes**:
    *   Seletor de Plano de Show + ações (`Novo`, `Renomear`, `Duplicar`, `Excluir`).
    *   Toggle `Editar Repertório` (evita reordenação/exclusão acidental no palco) permitindo adicionar músicas, adicionar divisores (`Bloco` / `Pausa`), mover cima/baixo, editar tom/anotações e remover/substituir itens *"Música indisponível"*.
    *   Lista de palco em alto contraste (título, tom, BPM dinâmico, notas, badges `TOCANDO`, `PRÓXIMA`, `Música indisponível`, divisores destacados).
    *   Toggle de escopo da mixagem (`Esta Música` vs `Padrão do Show`) e botões `Voltar ao padrão do show` / `Aplicar ao show`.
    *   Botões `Anterior` / `Próxima` e banner `"Fim do repertório"` / divisor atravessado.

#### 12. `frontend/src/components/TopTransportBar.tsx`, `TrackHeader.tsx` e `TimelineWorkspace.tsx` (Modify)
*   **Type / Scope**: Shell compartilhado (`mode: "studio" | "show"`) + arraste de avisos + desjargonização.
*   **Proposed Changes**:
    *   `TopTransportBar.tsx`: adicionar toggle `Estúdio | Modo Show` (travado quando há job/save); ocultar `Nova Música`, `Re-separar`, `Exportar` e `Loop` no Modo Show; ampliar alvos de `Play`/`Stop` no Modo Show; remover raw `separation_engine_used`.
    *   `TrackHeader.tsx`: trocar `STEM` por `FAIXA`, trocar `L/R` por `E/D`, ocultar/travar `Solo` quando `mode === "show" && isPlaying` (`OQ2 = A`), ampliar área de clique de `Mute` no Modo Show e exibir indicador discreto de override por faixa.
    *   `TimelineWorkspace.tsx`: aceitar `mode`, `regionsDirty`, `isPlaying`, `onCommitCueMove`; aplicar *Live-Guard* no Modo Show (bloquear seek por clique simples enquanto `isPlaying`); adicionar auto-follow horizontal do playhead; implementar arraste horizontal dos avisos no Estúdio com Pointer Events (`>= 5 px` threshold, `grabOffsetPx`, linha congelada, guia vertical de 1 tempo, badge `Compasso X · Tempo Y`, `Escape` cancela, commit no `pointerup`); remover `Motor:`, `buffers`, `px`, `Click para` → `Fim do Click`.

#### 13. `frontend/src/components/ImportModal.tsx`, `ProcessingView.tsx`, `RegionInspector.tsx`, `CueInspector.tsx`, `ExportInspector.tsx` e `TrimPanel.tsx` (Modify)
*   **Type / Scope**: Higienização completa de jargão via `uiLabels.ts` + correção de `CueInspector`.
*   **Proposed Changes**:
    *   Substituir todas as menções técnicas listadas em `FORBIDDEN_UI_TERMS` por rótulos musicais de `uiLabels.ts` (`Qualidade de Estúdio`, `Alta Qualidade`, `Padrão`, `Prévia Rápida`, `Tempo original preservado`, `Alinhado ao andamento`, `Avisos`, `Contagem Inicial`, `Final suave`, etc.).
    *   `ProcessingView.tsx`: exibir somente rótulo de `sub_stage`, barra de progresso, tempo decorrido e mensagens amigáveis (sem `CPU`/`CUDA`, sem `job.detail` cru com `.ckpt`/`tqdm`).
    *   `CueInspector.tsx`: reutilizar `barBeatToQuantTime()` ao criar/editar avisos (corrigindo `time_quant: 0`) e usar `time_signature_num` real da região como limite máximo do campo `Tempo`.

#### 14. `frontend/src/App.tsx` e `frontend/src/styles/studio.css` (Modify)
*   **Type / Scope**: Orquestração fina, guard de rascunhos, teclado seguro e estilos do Modo Show.
*   **Proposed Changes**:
    *   Conectar `useShowMode` e alternar `inspector-panel` ↔ `ShowSetlistPanel` conforme `appMode`.
    *   Corrigir bug de closure de `targetMix` em `openProjectIntoStudio` (calcular mix de forma síncrona antes de `loadProjectTracks`).
    *   Invalidar cache de pré-carregamento (`engineRef.current?.invalidateCache(id)`) em todas as mutações do Estúdio (`updateRegions`, `updateCues`, `updateClick`, `updateTrim`, re-separação concluída).
    *   Adicionar modal de guard de rascunhos (`regionsDirty || cuesDirty || clickDirty || trimDirty`) em `Estúdio → Modo Show` e na troca de projeto (`Salvar tudo e continuar` em sequência `trim → regions → click → cues` / `Descartar` / `Cancelar`).
    *   Hardening de teclado: `Espaço` ignora `e.repeat`, não duplica clique em botão/slider focado, debounce `150 ms`; `ArrowUp`/`ArrowDown` navegam o repertório no Modo Show; desabilitar `loopRegion` ao entrar no Modo Show.
    *   `studio.css`: estilos do `ShowSetlistPanel`, alvos ampliados de palco, cursor `grab`/`grabbing`, guia de *snap* e indicador de override (mudança visual mínima no restante do layout).

#### 15. `engine/tests/test_shows.py` (Create) e `frontend/src/__tests__/*.test.ts` (Create)
*   **Type / Scope**: Testes automatizados backend (`pytest`) e frontend (`vitest`).
*   **Proposed Changes**:
    *   `test_shows.py`: CRUD completo + duplicação com novos IDs + escrita atômica + rejeição de *path traversal* + itens `song`/`divider` + música repetida + sobrevivência a `DELETE /api/projects/{id}` + isolamento de `list_projects()` + não persistência de `solo` + idempotência de `migrate_show_plan`.
    *   `timelineGrid.test.ts`: *snap* de 1 tempo em região simples `4/4`, transição `4/4 -> 3/4 -> 6/8`, rollover de borda, clamping `[Compasso 1 Tempo 1, total_duration_sec)`, `speak_time_quant >= 0` e paridade com fórmula do backend.
    *   `showMix.test.ts`: merge granular `project -> show -> override`, `computeTrackOverridePatch` sem `solo`, `findNextPlayableSongIndex` pulando divisores e órfãos.
    *   `dejargon.test.ts`: varredura estática em `frontend/src/components/`, `frontend/src/App.tsx` e `frontend/src/uiLabels.ts` garantindo zero ocorrência de `FORBIDDEN_UI_TERMS` em strings visíveis ao usuário.

### Verification Plan

*   **Backend Tests**: `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_shows.py engine/tests/test_pipeline.py engine/tests/test_separation_pipeline.py engine/tests/test_trim_and_lead_in.py`
*   **Frontend Tests & Build**: `npm --prefix frontend test && npm --prefix frontend run build` (`vitest run` + `tsc -b && vite build`).
*   **Manual / E2E (UI)**:
    *   Alternar `Estúdio ↔ Modo Show` com rascunhos pendentes (validar guard), montar/duplicar Plano de Show, ajustar mix padrão vs override de música, validar auto-save após reload e remoção de música órfã.
    *   Reproduzir música no Modo Show (inclusive desfocando a janela) e confirmar parada automática ao fim, avanço para próxima música válida em `00:00.0` (pulando divisor) e espera por Play manual.
    *   Confirmar *Live-Guard* tocando (seek travado, clicar outra música marca *"Próxima"*, `Solo` travado, `Espaço` sem duplo disparo).
    *   Arrastar avisos no Estúdio entre compassos e regiões diferentes (validar *snap* de 1 tempo, ausência de pulo de linha, `cuesDirty = true` e preservação até clicar em salvar).

--------------------------------------------------------------------------------

*Drafted with EGM*


