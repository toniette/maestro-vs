# Pipeline de Separação SOTA, Coerência de Cama Harmônica e Bypass Inteligente de Quantização

*   **Author:** toniettebusinessgroup
*   **Status:** Proposed
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

Este documento especifica a reformulação do pipeline de separação de stems, ganho, quantização e re-separação do MaestroVS para entregar qualidade de palco em VS multipista rodando primeiro em CPU local (`AMD Ryzen 7 5700U`, 8 núcleos / 16 threads, 15 GiB RAM, sem GPU NVIDIA) e preparado via fronteira de adaptador para offload em GPU na nuvem no futuro.

O caso principal em palco consiste em mutar `vocals`, `drums` e `bass` enquanto os músicos tocam ao vivo sobre a cama harmônica `guitar + piano + other`. A arquitetura substitui o caminho padrão atual (`htdemucs_6s`) por separação SOTA baseada em `BS-RoFormer-SW` via `audio-separator`, elimina fontes comprovadas de degradação no pipeline (limitação independente de pico em 4 pontos, decodificação divergente de MP3/M4A e re-síntese desnecessária no RubberBand R3) e adiciona re-separação atômica de projetos existentes preservando regiões de andamento e cues de regência.

## The Problem

Testes práticos em músicas reais (como `Marcos & Belutti - Então Foge`, projeto `vs_de1929b838`) e auditoria do código atual revelaram quatro causas concretas da baixa qualidade percebida nos stems isolados e na cama harmônica:

1. **Limitação estrutural do separador padrão (`htdemucs_6s`, `--shifts 1`)**: em `engine/maestro_engine/separator.py`, o modelo antigo de 6 stems gera artefatos aquosos, vazamento vocal/de pratos e buracos espectrais em `guitar` (`-22,4 dB`), `piano` (`-31,0 dB`) e `other` (`-25,3 dB`), resultando em SNR de reconstrução somada de apenas `12,2 dB` contra o `source.wav`.
2. **Clamping independente de pico quebrando balanço e fase**: `save_audio_wav()` em `engine/maestro_engine/audio_io.py` atenua individualmente qualquer faixa com pico acima de `0,966` (`-0,3 dBFS`) em quatro etapas distintas (`raw_stems/`, entrada do RubberBand, `tracks/` e `exporter.py`). Além disso, o `audio-separator` aplica normalização independente por stem por padrão (`normalization_threshold=0.9`), desbalanceando a soma `guitar + piano + other`.
3. **Re-síntese desnecessária e desacoplada no RubberBand R3**: `quantize_stems()` em `engine/maestro_engine/tempo_quantizer.py` processa os 6 stems separadamente via `rubberband -3` mesmo quando `orig_bpm == target_bpm` (0% de alteração de andamento), adicionando *smearing* de transientes, queda de `-0,6` a `-1,6 dB` e ~3,5 min de CPU desperdiçados.
4. **Riscos operacionais e de integridade na evolução para SOTA local/nuvem**: o backend hoje dispara threads sem limite de concorrência em `server.py` (risco de OOM em 15 GiB RAM), mantém `JOBS` apenas em RAM sem cancelamento nem recuperação após reload, envia o arquivo MP3/M4A bruto ao separador (risco de offset de 13–48 ms), engole erros neurais caindo silenciosamente para `fast_dsp`, não versiona `project.json` e contém uma definição duplicada de `reanalyze_project_from_raw_stems()` em `pipeline.py`.

## Goals

*   **G1 — Qualidade SOTA na Cama Harmônica (`guitar + piano + other`)**: substituir `htdemucs_6s` como motor principal por separação SOTA via `audio-separator` (`BS-RoFormer-SW` 6 stems) com WAV PCM canônico de entrada (lag de alinhamento `0` amostras) e conservação de coerência dentro da cama harmônica, sem despejar vazamento de `vocals`/`drums`/`bass` dentro de `other`.
*   **G2 — Integridade de Ganho e Soma**: eliminar limitação independente de pico em arquivos intermediários (usando float 32-bit `PCM_F32` em `raw_stems/` e scratch do RubberBand) e aplicar um único fator de ganho vinculado nos 6 stems musicais ao materializar WAVs PCM 16/24-bit, persistindo o fator aplicado no `ProjectMap`.
*   **G3 — Bypass Inteligente de RubberBand R3**: pular integralmente a re-síntese de phase-vocoder quando o projeto tiver região única com erro cumulativo máximo nas âncoras interiores de compasso `<= 4 ms`, preservando o recorte `origin_sample`, a pré-contagem (`count_in_samples`) e o pickup.
*   **G4 — Fronteira Plugável Local-First Pronta para GPU em Nuvem**: isolar a separação atrás de um contrato `SeparationBackend` orientado a arquivo canônico, progresso e cancelamento; executar localmente em subprocesso efêmero com fila de concorrência máxima `1` e diretório de modelos persistente (`MAESTRO_MODELS_DIR`, nunca `/tmp`), deixando o encaixe de um futuro `RemoteGpuBackend` desacoplado do pipeline.
*   **G5 — Re-Separação Atômica Preservando Edições**: permitir re-separar projetos já existentes via job assíncrono (`POST /api/projects/{id}/reseparate`) com lock por `project_id` (`409 Conflict` em mutações concorrentes), escrita em staging e troca atômica (`os.replace`), preservando `regions`, `cues`, `click`, `regencia` e estados de mixer.
*   **G6 — Retrocompatibilidade, Observabilidade e UX Acionável**: versionar `ProjectMap` (`schema_version`), manter leitura integral de projetos antigos (`htdemucs_6s`, `htdemucs`, `fast_dsp`), remover fallback silencioso para `fast_dsp`, registrar telemetria estruturada (modelo, dispositivo, SNR, ganho vinculado, modo de quantização, tempos) e oferecer cancelamento + status de download vs. inferência em `ProcessingView.tsx`.
*   **G7 — Gate Empírico para Restauração/Cascata**: fornecer harness reproduzível de avaliação (SNR da cama harmônica, vazamento vocal/bateria, RAM de pico `< 8 GiB` e tempo no Ryzen 7 5700U) para decidir com dados se restauração neural (ex.: *Apollo* a montante ou no barramento `backing_bed`) ou cascata vocal em 2 estágios entra em fase posterior.

## Non-Goals

*   **NG1 — Infraestrutura de GPU em Nuvem**: provisionamento de servidor remoto, autenticação, cobrança, storage de objetos e autoscaling ficam fora desta entrega (apenas a interface `SeparationBackend` e seu adaptador local são implementados agora).
*   **NG2 — Re-síntese Generativa por Stem Isolado**: modelos generativos/difusão por stem individual estão fora de escopo por alucinação musical e perda de coerência de fase em VS ao vivo.
*   **NG3 — Restauração Neural Independente por Stem na Fase Inicial**: *Apollo* ou de-bleed neural per-stem não entra no caminho padrão antes do benchmark A/B sobre a saída do `BS-RoFormer-SW` + ganho vinculado + bypass R3.
*   **NG4 — Controles Manuais de DSP por Stem na UI**: não serão adicionados sliders de EQ, de-bleed ou restauração individual por faixa; a cadeia de qualidade atua automaticamente.
*   **NG5 — Empacotamento de Pesos no Instalador e Alteração do Esquema de 6 Stems**: checkpoints (centenas de MB / GB) continuam sob demanda em `MAESTRO_MODELS_DIR`, e o mixer/exportador mantém o esquema canônico de 6 stems (`drums`, `bass`, `guitar`, `piano`, `vocals`, `other`) + 2 guias (`click`, `regencia`).

## Open Questions

As decisões arquiteturais iniciais (`OQ1`, `OQ2`, `OQ3`) foram resolvidas pelo autor e incorporadas ao *Technical Plan* abaixo. Permanece apenas a validação empírica de fase posterior:

*   **OQ4 (Fase 4 — pós-benchmark)**: após medir a saída da cascata `BS-RoFormer` em 2 estágios + ganho vinculado + bypass R3 em músicas reais (incluindo `vs_de1929b838`), decidir se restauração de largura de banda a montante (ex.: *Apollo* com gate de corte espectral `> 16 kHz`) traz ganho audível que justifique o custo adicional em CPU/nuvem.

## Critical User Journeys (CUJs)

### CUJ 1: Importação de Música Nova com Separação SOTA Local e Bypass R3
*   **Given**: Usuário rodando MaestroVS localmente em CPU (`Ryzen 7 5700U`), com `audio-separator` instalado; arquivo de música de estúdio em MP3/WAV com andamento constante (ex.: `87,0 BPM`).
*   **When**: Usuário seleciona o perfil de máxima qualidade no `ImportModal` e clica em processar.
*   **Then**: Se o checkpoint ainda não estiver em `MAESTRO_MODELS_DIR`, o `ProcessingView` exibe progresso explícito de download único e depois progresso da inferência em subprocesso isolado (com dispositivo `CPU` e botão **Cancelar**). A fila limita concorrência neural a `1`. Ao concluir, o sistema salva `raw_stems` em float32 sem clamping, aplica bypass do RubberBand R3 (erro cumulativo `<= 4 ms`), aplica ganho vinculado nos 6 stems finais e abre o estúdio exibindo o perfil usado e o status `Bypass (sem time-stretch)`. Quando `vocals`, `drums` e `bass` são mutados, `guitar + piano + other` soam limpos e sincronizados com o click.

### CUJ 2: Re-Separação Atômica de Projeto Existente Preservando Regiões e Cues
*   **Given**: Projeto já salvo em disco (ex.: `vs_de1929b838`, originalmente separado com `htdemucs_6s`) contendo `source.*`, regiões de andamento ajustadas e cues de regência editados pelo músico.
*   **When**: Usuário aciona **Re-separar Stems** escolhendo o motor SOTA (`BS-RoFormer-SW`).
*   **Then**: O servidor enfileira um job assíncrono (`POST /api/projects/{id}/reseparate`), bloqueia mutações concorrentes no mesmo `project_id` (`409 Conflict`), decodifica o mesmo WAV canônico de `source.*`, executa a separação em staging, valida comprimento exato e lag `0`, re-aplica a quantização (ou bypass R3) sobre as regiões existentes sem re-executar detecção de BPM/estrutura, troca diretórios e `project.json` atomicamente e recarrega o áudio no estúdio mantendo `regions`, `cues`, `click`, `regencia` e estados de mute/solo do mixer. Se o usuário cancelar ou ocorrer erro, o projeto anterior permanece intacto.

### CUJ 3: Falha Operacional Explícita ou Cancelamento sem Degradação Silenciosa
*   **Given**: Job de separação SOTA em andamento localmente (sem internet no primeiro download, falta de memória/disco ou cancelamento pelo usuário).
*   **When**: Ocorre falha no download/subprocesso ou o usuário clica em **Cancelar** no `ProcessingView`.
*   **Then**: O subprocesso local é encerrado imediatamente (liberando RAM), diretórios de staging são limpos, o job muda para `failed` ou `cancelled` com mensagem acionável em português (ex.: orientando conexão única para cache de pesos ou escolha de motor mais leve), e o sistema **nunca** substitui silenciosamente os stems por `fast_dsp`.

## Technical Plan (Architecture)

### 1. Decisões Arquiteturais Travadas
- **Topologia SOTA padrão (OQ1 = B)**: cascata em 2 estágios via `audio-separator`:
  1. **Estágio 1 (Isolação Vocal)**: `model_bs_roformer_ep_317_sdr_12.9755.ckpt` separa `vocals` e `instrumental` a partir do WAV PCM canônico de entrada.
  2. **Estágio 2 (Separação Instrumental)**: `BS-Roformer-SW.ckpt` roda exclusivamente sobre `instrumental` para extrair `drums`, `bass`, `guitar` e `piano`.
- **Conservação estrita na cama harmônica (OQ3 = A)**: com `vocals` já isolado no Estágio 1, define-se o barramento harmônico `backing_bed = instrumental - drums - bass` e `other = backing_bed - guitar - piano` (equivalente a `other = instrumental - drums - bass - guitar - piano`). Assim, quando `vocals`, `drums` e `bass` ficam mutados no PA, `guitar + piano + other == backing_bed` com reconstrução exata de fase e zero buracos espectrais, mantendo o erro de estimação vocal fora de `other`.
- **Bypass zero-warp com BPM fracionário nativo (OQ2 = A)**: em faixas de estúdio estáveis (região única com coerência circular `>= 0,68` e resíduo mediano `< 28 ms` em `_fit_linear_beat_grid`), o sistema preserva o BPM fracionário nativo detectado (ex.: `120,42 BPM` ou `87,00 BPM`) como `target_bpm` padrão em vez de forçar arredondamento para inteiro. O bypass do RubberBand R3 é ativado quando `len(regions) == 1` e o erro cumulativo máximo nas âncoras interiores de `timemap_pairs` é `<= 4 ms`.

### 2. Fluxo de Dados e Fronteira Plugável (`SeparationBackend`)

```text
source.<ext> (imutável)
      │
      ▼  [1. Decodificação Canônica — audio_io.load_audio_stereo]
canonical_44k1_f32.wav (44.1 kHz, stereo, float32, sem clamping)
      │
      ▼  [2. SeparationBackend (Local Subprocess | Futuro Cloud GPU)]
      ├─► Estágio 1 (Subprocesso 1): model_bs_roformer_ep_317_sdr_12.9755.ckpt
      │      └─► vocals.wav, instrumental.wav  (normalização interna OFF)
      │      └─► [processo encerra -> 100% RAM liberada ao SO]
      └─► Estágio 2 (Subprocesso 2): BS-Roformer-SW.ckpt sobre instrumental.wav
             └─► drums.wav, bass.wav, guitar.wav, piano.wav
             └─► [processo encerra -> 100% RAM liberada ao SO]
      │
      ▼  [3. Verificação de Alinhamento + Conservação de Cama Harmônica]
pad_or_trim(N) + check cross-correlation lag == 0
other = instrumental - drums - bass - guitar - piano
Persist raw_stems/*.wav em PCM_F32 (float32, sem peak limiting)
      │
      ▼  [4. Análise de Andamento (ou reutilização em Re-Separação)]
analyze_tempo_regions (preserva BPM fracionário nativo em faixas estáveis)
      │
      ▼  [5. Quantização em Camadas — tempo_quantizer.quantize_stems]
      ├─► Erro cumulativo interior <= 4 ms & 1 região -> IDENTITY BYPASS
      │      (recorte origin_sample + prepend count_in + fade pickup, 0 warp)
      └─► Caso contrário -> RubberBand R3 (-3 -D --timemap)
      │
      ▼  [6. Materialização Final + Ganho Vinculado]
G = min(1.0, 0.966 / max_peak(6 stems musicais))
Persist tracks/{stem}.wav em PCM_24 multiplicados pelo mesmo G
Click e Regência salvos independentemente (não entram no cálculo de G)
      │
      ▼  [7. Commit Atômico]
Troca staging -> diretório ativo + os.replace(project.json.tmp, project.json)
```

### 3. Contrato do `SeparationBackend` (Local-First, Pronto para Nuvem)
Para evitar reescrever o pipeline quando houver GPU remota sem introduzir complexidade prematura de `async/await` no motor de áudio, a abstração fica concentrada em um módulo dedicado (`engine/maestro_engine/separation_backends.py`) mantendo o orquestrador síncrono dentro da fila de jobs em background do `server.py`:

- **Protocolo `SeparationBackend`**:
  - `backend_id: str` (`"local"` | futuro `"remote_gpu"`)
  - `capabilities() -> BackendCapabilities`: informa disponibilidade, dispositivo (`cpu`/`cuda`/`remote`), modelos em cache vs. download pendente e estimativa de custo.
  - `separate(request: SeparationRequest, progress_cb, cancel_event: threading.Event) -> SeparationResult`: recebe **exclusivamente** `canonical_wav_path: Path`, `sample_rate`, `model_preset`, `output_dir: Path`, callback de progresso estruturado (`sub_stage`, `progress`, `detail`) e evento de cancelamento.
- **`LocalAudioSeparatorBackend`**:
  - Executa cada estágio da cascata em **subprocesso Python isolado** (`subprocess.Popen` chamando um worker fino `python -m maestro_engine.separation_worker`) com `normalization_threshold` desativado (`output_format="WAV"`, float32/PCM sem normalização independente) e diretório persistente `MAESTRO_MODELS_DIR` (padrão `~/.maestro_vs/models`, nunca `/tmp`).
  - Monitora `cancel_event` em loop leve durante a leitura de stdout/stderr estruturado (JSON-lines de progresso de download e chunks); se cancelado, encerra o grupo de processos (`SIGTERM` -> `SIGKILL`) garantindo devolução imediata de RAM ao SO.
  - Define `OMP_NUM_THREADS` / `MKL_NUM_THREADS` / `torch.set_num_threads` limitados aos núcleos físicos (`<= 8` no Ryzen 7 5700U) para evitar contenção de cache L3 e travamento da máquina.
  - Mantém adaptadores legados (`LocalDemucsBackend` para `htdemucs_6s`/`htdemucs` e `LocalFastDspBackend` para `fast_dsp`) atrás do mesmo protocolo.
  - **Sem fallback silencioso**: qualquer falha em separação neural (`ModelDownloadError`, `SeparationOOMError`, `SeparationCancelledError`, erro de subprocesso) aborta o job com erro estruturado em português e preserva qualquer projeto anterior intacto.
- **Ponto de extensão para nuvem (`RemoteGpuBackend`, NG1)**: implementará exatamente `SeparationBackend.separate(...)` enviando o WAV canônico convertido para FLAC 24-bit via `httpx`, consultando status remoto com suporte a `cancel_event` e baixando os stems em FLAC 24-bit sem alterar `pipeline.py`, `tempo_quantizer.py` nem `exporter.py`.

### 4. Controle de Concorrência, Fila de Jobs e Locks de Projeto
- **Semáforo neural local (`max_concurrent_neural_jobs = 1`)**: no `server.py`, um executor com fila FIFO garante que apenas **1 job neural pesado** rode por vez na CPU local (evitando OOM em 15 GiB RAM); jobs subsequentes permanecem visíveis em estado `queued`.
- **Lock por `project_id`**: um dicionário de locks por projeto rejeita mutações concorrentes (`PUT /regions`, `PUT /cues`, `PUT /click`, `POST /reseparate`, `POST /reanalyze`, `DELETE /projects/{id}`) com HTTP `409 Conflict` enquanto um job ativo estiver escrevendo naquele projeto.
- **Cancelamento e recuperação de jobs**:
  - Novo endpoint `POST /api/jobs/{job_id}/cancel` sinaliza `cancel_event` e encerra o subprocesso ativo.
  - Novo endpoint `GET /api/jobs` lista jobs ativos/recentes para que o `App.tsx` recupere automaticamente o progresso de uma separação longa caso o usuário recarregue a página (`F5`), em vez de perder visibilidade do job.
  - O poller em `App.tsx` passa a limitar falhas consecutivas (ex.: 5 erros seguidos ou `404`) exibindo mensagem acionável em vez de girar indefinidamente.

### 5. Invariantes de Áudio: Ganho Vinculado, Alinhamento e Bypass R3
- **Catálogo único de stems**: centralizar `CANONICAL_STEMS = ("drums", "bass", "guitar", "piano", "vocals", "other")` em um único módulo importado por `separator.py`, `models.py`, `pipeline.py` e `exporter.py`.
- **Separação de I/O interno vs. entrega PCM (`audio_io.py`)**:
  - `save_audio_wav(..., bit_depth=24, peak_limit: bool = True, gain_scale: float = 1.0)` e suporte explícito a `subtype="FLOAT"` (`bit_depth=32`) para intermediários (`raw_stems/*.wav` e scratch de entrada do RubberBand), sempre com `peak_limit=False` para preservar amplitudes exatas acima de `1,0`.
  - Nova função `compute_linked_gain(stems: Dict[str, np.ndarray], ceiling: float = 0.966) -> float` calcula um único escalar `G = min(1.0, ceiling / max_peak)` sobre os 6 stems musicais. Todos os 6 stems finais em `tracks/` (e em `exporter.py`) recebem o mesmo `G`, preservando exatamente a soma `guitar + piano + other == G * backing_bed`.
- **Verificação de alinhamento sample-a-sample**: antes de computar `other = instrumental - drums - bass - guitar - piano`, cada stem é ajustado via `pad_or_trim` ao comprimento exato `N` de `full_audio`, e a correlação cruzada entre `vocals + instrumental` e `full_audio` em uma janela de `±2048` amostras verifica `lag == 0` (corrigindo deslocamento inteiro se o modelo introduzir padding fixo e registrando `alignment_lag_samples` na telemetria).
- **Bypass de identidade no RubberBand R3 (`tempo_quantizer.py`)**:
  - Predicado determinístico `should_bypass_quantization(analysis, sr, max_drift_ms=4.0) -> tuple[bool, float]`: retorna `True` quando `len(analysis.regions) == 1` e o erro cumulativo máximo `max(|s_o - s_q|)` em todas as âncoras interiores de `timemap_pairs` (excluindo o par final de fechamento de compasso) é `<= max_drift_ms`.
  - No caminho de bypass, `quantize_stems` pula `_warp_audio_rubberband` nos 6 stems, executando apenas o recorte `origin_sample`, o `prepend_silence(count_in_samples)`, o fade-in de 10 ms do pickup na cauda da pré-contagem e o `pad_or_trim(total_target_samples)`.
  - No caminho de warp (quando `len(regions) > 1` ou o usuário edita o BPM), o sistema mantém RubberBand R3 e testa na implementação se o binário `rubberband 3.3.0` aceita acoplamento multi-canal para o grupo harmônico (6 canais = `guitar + piano + other`) com fallback explícito para execução por stem se o CLI não suportar >2 canais acoplados.

### 6. Re-Separação Atômica e Evolução de Schema (`schema_version = 2`)
- **Retrocompatibilidade do `ProjectMap` (`models.py`)**:
  - Manter `htdemucs_6s`, `htdemucs` e `fast_dsp` válidos em `SeparationEngine`, adicionando `BS_ROFORMER_CASCADE = "bs_roformer_cascade"` (novo padrão SOTA em 2 estágios) e `BS_ROFORMER_SW = "bs_roformer_sw"` (6 stems em passe único opcional).
  - Adicionar `schema_version: int = 2`, `source_relpath: Optional[str] = None`, `source_num_samples: Optional[int] = None` e `processing_telemetry: Optional[ProcessingTelemetry] = None` (com todos os campos novos opcionais/com defaults seguros).
  - Adicionar `migrate_project_map(raw: dict) -> dict` antes de `ProjectMap.model_validate` e registrar em log (`logging.warning`) qualquer erro de leitura em `list_projects()` em vez de engolir silenciosamente.
- **Limpeza de dívida técnica (`pipeline.py`)**: remover a segunda definição duplicada de `reanalyze_project_from_raw_stems()` e unificar a cauda comum de renderização em `_render_and_commit_tracks(...)`.
- **Fluxo de Re-Separação Atômica (`POST /api/projects/{project_id}/reseparate`)**:
  1. Valida existência de `source.*` e adquire lock do `project_id`; enfileira job assíncrono retornando `{job_id, project_id}`.
  2. Carrega `source.*` no WAV canônico, executa `SeparationBackend` e grava novos stems float32 em `staging/<job_id>/raw_stems/`.
  3. Reutiliza `project.regions`, `project.beat_times_orig`, `project.cues`, `project.bpm_curve`, `click` e `regencia` via `build_quantized_grid_from_regions` + `quantize_stems` (com bypass R3 se aplicável) + `recompute_all_cue_times`, gerando novos `staging/<job_id>/tracks/` com ganho vinculado e preservando `muted`/`solo`/`default_volume`/`default_pan` das faixas existentes.
  4. Faz troca atômica (`raw_stems/` e `tracks/` via rename de backup temporário + `os.replace` em `project.json`), removendo backup após sucesso. Em caso de erro ou cancelamento, remove apenas `staging/<job_id>/` e o projeto anterior segue intacto.

### 7. Telemetria, Saúde da API e Experiência na Interface
- **Telemetria persistida (`ProcessingTelemetry`)**: grava no `project.json` `backend_id`, `models_used`, `device`, `residual_policy`, `harmonic_bed_snr_db`, `alignment_lag_samples`, `linked_gain_scale`, `linked_gain_db`, `quantization_mode` (`"bypass_identity"` | `"rubberband_r3"` | `"librosa_fallback"`), `max_timemap_drift_ms`, tempos por etapa (`separate_sec`, `quantize_sec`, `total_sec`) e lista `warnings`.
- **`/api/health` ampliado (retrocompatível)**: mantém `demucs_available`, `rubberband_available`, `ffmpeg_available`, `edge_tts_available`, `espeak_available` e `voices`, e adiciona `audio_separator_available`, `device` (`"cpu"` | `"cuda"`), `models_dir`, `cached_models` e `active_backend`.
- **Frontend (`ImportModal.tsx`, `ProcessingView.tsx`, `RegionInspector.tsx`, `App.tsx`)**:
  - Corrige o bug do `useState` preso em `fast_dsp` sincronizando o perfil padrão assim que `/api/health` responde (sem sobrescrever escolha manual do usuário).
  - Apresenta perfis claros em português (`Estúdio SOTA — 2 Estágios (BS-RoFormer)`, `SOTA 6 Stems Rápido (BS-RoFormer-SW)`, `Legado (Demucs 6 Stems)`, `Preview Rápido (DSP)`), badge de dispositivo (`CPU` vs `GPU`) e aviso quando haverá download único de pesos na 1ª execução.
  - Atualiza `ProcessingView.tsx` com sub-fase (download de modelo vs. estágio 1 vocal vs. estágio 2 instrumental vs. quantização), tempo decorrido, badge `CPU`/`GPU` e botão **Cancelar**.
  - Adiciona ação **Re-separar Stems** no cabeçalho/estúdio (exibindo qual motor gerou o projeto atual e preservando `mixStates` ao recarregar após re-separação).
  - Atualiza `RegionInspector.tsx` para exibir o modo real de quantização (`Bypass · Original sem time-stretch` vs. `RubberBand R3`) e precisão decimal consistente entre `original_bpm` e `target_bpm`.

## Alternatives Considered

### Alternativa A: Passe único `BS-RoFormer-SW` (6 stems) como padrão local
*   **Prós**: metade do tempo de inferência e do consumo de disco em pesos em comparação à cascata em 2 estágios; menor latência em CPU Ryzen 7 5700U.
*   **Contras**: isolação vocal inferior ao modelo vocal dedicado (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`), deixando mais vazamento vocal residual na cama harmônica (`guitar + piano + other`) quando `vocals` fica mutado no PA.
*   **Motivo da rejeição**: Rejeitada pelo autor em OQ1: priorizou-se máxima rejeição vocal na cama harmônica ao vivo (cascata em 2 estágios como padrão SOTA). O passe único `bs_roformer_sw` permanece disponível como perfil opcional mais rápido.

### Alternativa B: Re-síntese generativa por difusão em cada stem isolado
*   **Prós**: pode preencher agudos perdidos e criar textura artificial em stems muito degradados.
*   **Contras**: risco alto de alucinar notas, ataques e harmonia inexistentes; destrói alinhamento de fase entre stems quando somados no PA; custo computacional proibitivo em CPU.
*   **Motivo da rejeição**: Rejeitada pelo autor: inaceitável para VS de palco onde fidelidade harmônica e fase entre faixas são requisitos obrigatórios.

### Alternativa C: Restauração neural *Apollo* independente por stem (`guitar`, `piano`, `other`) já na Fase 1
*   **Prós**: tenta suavizar artefatos de largura de banda em stems individuais solados.
*   **Contras**: operador não-linear que gera fases independentes em altas frequências (`F(G) + F(P) + F(O) != F(G + P + O)`), causando *comb filtering* quando `guitar + piano + other` somam no palco; multiplica o custo em CPU por 3x–6x; ataca perda de codec MP3 antes de corrigir as causas primárias (separador, clamping e RubberBand).
*   **Motivo da rejeição**: Adiada para avaliação empírica na Fase 4 (`OQ4`), restrita a aplicação única a montante ou no barramento `backing_bed` com reprojeção linear caso o benchmark A/B indique necessidade.

### Alternativa D: Conservação global de resíduo (`other = mix - soma de 5 stems`) ou saída direta sem conservação
*   **Prós**: conservação global garante SNR infinito na soma das 6 faixas; saída direta evita transferir erro de bateria/baixo para `other`.
*   **Contras**: a conservação global despeja reverb vocal e erro de voz/bateria diretamente em `other` (aberto no PA); a saída direta sem conservação pode deixar buracos espectrais na soma `guitar + piano + other`.
*   **Motivo da rejeição**: Rejeitada pelo autor em OQ3: adotou-se conservação estrita **sobre `instrumental` já livre de voz** (`other = instrumental - drums - bass - guitar - piano`), eliminando vazamento vocal em `other` e preservando corpo pleno na soma da cama harmônica.

### Alternativa E: Manter `Demucs --shifts 2` + pós-processamento DSP apenas
*   **Prós**: menor tempo em CPU local (~2–4 min/música) e sem nova dependência (`audio-separator`).
*   **Contras**: não supera o teto de separação do `htdemucs_6s` em violão, guitarra, sanfona e teclado embolados na região média.
*   **Motivo da rejeição**: Rejeitada pelo autor: o objetivo é alcançar o maior teto de qualidade disponível (SOTA RoFormer).

### Alternativa F: Arredondamento forçado para BPM inteiro com resample polifásico (`< 0,3%`) ou RubberBand binário
*   **Prós**: mantém BPM sempre inteiro em `RegionInspector` e equipamentos externos que não aceitam decimais.
*   **Contras**: resample polifásico altera levemente o pitch (`< 5 cents`) e perde bypass bit-a-bit; o modo binário força RubberBand R3 (com *smearing* e minutos de CPU) em faixas de estúdio gravadas em BPM fracionário (ex.: `120,4 BPM`).
*   **Motivo da rejeição**: Rejeitada pelo autor em OQ2: priorizou-se fidelidade zero-warp preservando o BPM fracionário nativo em faixas estáveis (mantendo edição manual para BPM inteiro quando desejado).

### Alternativa G: Reescrever o pipeline inteiro para `async/await` e já provisionar infraestrutura de GPU em nuvem
*   **Prós**: suporte nativo a webhooks e múltiplos workers distribuídos desde o primeiro dia.
*   **Contras**: grande complexidade sem provedor de nuvem escolhido; o pipeline já roda de forma não bloqueante dentro da fila de jobs em background do `server.py`.
*   **Motivo da rejeição**: Adiada (NG1): a interface `SeparationBackend` baseada em WAV canônico + `progress_cb` + `cancel_event` prepara a troca futura para `RemoteGpuBackend` (FLAC 24-bit via `httpx`) sem custo arquitetural prematuro.

--------------------------------------------------------------------------------

## Non-Functional Requirements

- **Performance, RAM e Concorrência (CPU Local — Ryzen 7 5700U / 15 GiB RAM)**:
  - Concorrência máxima para separação neural local travada em **`1` job ativo** (fila FIFO para demais uploads/re-separações).
  - Pico de memória RSS do worker local mantido abaixo de **`8 GiB`** executando cada estágio da cascata (`Estágio 1` e `Estágio 2`) em subprocessos efêmeros sequenciais que devolvem 100% da RAM ao SO ao terminar.
  - Threads de inferência limitadas aos núcleos físicos (`OMP_NUM_THREADS=8`, `MKL_NUM_THREADS=8`) para manter a UI e o SO responsivos durante corridas longas.
  - Bypass zero-warp reduz a etapa de quantização de ~3,5 min para `< 2 s` em faixas de estúdio constantes.
- **Armazenamento e Cache de Modelos**:
  - Pesos dos modelos (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`, `BS-Roformer-SW.ckpt` e respectivos `.yaml`, ~1–2 GB no total) armazenados exclusivamente em `MAESTRO_MODELS_DIR` persistente (padrão `~/.maestro_vs/models`), **nunca em `/tmp`**.
  - Intermediários `raw_stems/*.wav` em float 32-bit ocupam ~380 MB por música de 3,5 min (~33% a mais que PCM 24-bit); checagem de espaço livre mínimo (ex.: `>= 1,5 GB`) antes de iniciar re-separação com staging.
- **Confiabilidade, Rollback e Retrocompatibilidade**:
  - `schema_version = 2` com função `migrate_project_map()` idempotente garantindo leitura de 100% dos projetos legados (`htdemucs_6s`, `htdemucs`, `fast_dsp`).
  - Re-separação atômica via diretórios `staging/<job_id>/` + troca por rename + `os.replace` em `project.json`: qualquer erro, OOM ou cancelamento remove apenas o staging e preserva o projeto anterior intacto.
  - Lock exclusivo por `project_id` retornando HTTP `409 Conflict` em mutações concorrentes durante job ativo.
  - Proibição de fallback silencioso para `fast_dsp`: falhas neurais falham explicitamente com mensagem acionável em português.
- **Observabilidade e Segurança de Dados**:
  - Logging estruturado (`logging`) correlacionado por `job_id` e `project_id` em todos os módulos do motor, preservando tracebacks e `stderr` de subprocessos.
  - Telemetria quantitativa persistida em `project.json` (`harmonic_bed_snr_db`, `alignment_lag_samples`, `linked_gain_db`, `quantization_mode`, `max_timemap_drift_ms`, tempos por etapa).
  - Operação 100% local após o cache inicial dos pesos; nenhum áudio do usuário é enviado para serviços externos enquanto o backend for `"local"`.

### Additional Resources

*   Brief de brainstorm consolidado: [concepts_brief.md](../../concepts_brief.md)
*   Documentação atual do projeto: [README.md](../../README.md)

### Future Improvements

*   **Backend `RemoteGpuBackend` (Cloud GPU)**: implementar o adaptador remoto sobre `SeparationBackend` com upload/download lossless em FLAC 24-bit via `httpx`, persistência de jobs em SQLite e reconciliação pós-reinício.
*   **Gate Empírico *Apollo* (`OQ4`)**: caso o benchmark pós-Fase 3 em músicas lossy/MP3 ainda evidencie perda de agudos, adicionar restauração única a montante (com detector de corte espectral `> 16 kHz`) ou no barramento `backing_bed` com reprojeção linear.
*   **Bypass parcial por região + compressão lossless de `raw_stems` em FLAC 24-bit**: reduzir em ~50% o footprint em disco para repertórios extensos (>30 músicas) e permitir bypass seletivo em músicas mistas (estúdio + aceleração no final).

## Detailed Implementation Plan

Todas as alterações abaixo estão organizadas em uma única lista unificada (executáveis em ordem incremental de Fases 0 a 4 sem quebrar projetos existentes). Nenhum código de produção é gerado neste documento — apenas contratos, assinaturas e racional por arquivo.

### Target Files to Create/Modify

#### 1. `engine/maestro_engine/stems_catalog.py` (Create)
*   **Type / Scope**: Python Core Module (Fonte única de verdade do catálogo de stems)
*   **Proposed Changes**: Definir `CANONICAL_STEMS = ("drums", "bass", "guitar", "piano", "vocals", "other")`, `GUIDE_IDS = ("click", "regencia")`, `STEM_METADATA`, `GUIDE_METADATA` e `EXPORT_FILE_NAMING`, removendo duplicações espalhadas por `separator.py`, `models.py`, `pipeline.py` e `exporter.py`.

#### 2. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Python Pydantic Schemas (`schema_version = 2`)
*   **Proposed Changes**:
    *   Estender `SeparationEngine` mantendo todos os valores legados (`htdemucs_6s`, `htdemucs`, `fast_dsp`) e adicionando `BS_ROFORMER_CASCADE = "bs_roformer_cascade"` e `BS_ROFORMER_SW = "bs_roformer_sw"`.
    *   Adicionar `ProcessingTelemetry` (`backend_id`, `models_used`, `device`, `residual_policy`, `harmonic_bed_snr_db`, `alignment_lag_samples`, `linked_gain_scale`, `linked_gain_db`, `quantization_mode`, `max_timemap_drift_ms`, `stage_timings_sec`, `warnings`).
    *   Adicionar em `ProjectMap` (todos com defaults retrocompatíveis): `schema_version: int = 2`, `source_relpath: Optional[str] = None`, `source_num_samples: Optional[int] = None`, `processing_telemetry: Optional[ProcessingTelemetry] = None`.
    *   Adicionar `migrate_project_map(raw: dict) -> dict` idempotente para migrar projetos `schema_version = 1` antes de `ProjectMap.model_validate`.
    *   Estender `JobProgress` com `sub_stage: str = ""`, `device: Optional[str] = None`, `cancellable: bool = False`, `started_at: Optional[str] = None` e status `"cancelled"`.
    *   Importar o default de `ExportRequest.include_tracks` a partir de `stems_catalog.py`.

#### 3. `engine/maestro_engine/audio_io.py` (Modify)
*   **Type / Scope**: Python Audio I/O & Gain Invariants
*   **Proposed Changes**:
    *   Alterar `save_audio_wav(path, audio, sr=44100, bit_depth=24, peak_limit=True, gain_scale=1.0)` para suportar `bit_depth=32` (`subtype="FLOAT"` sem clamping), `peak_limit=False` para I/O interno e aplicação determinística de `gain_scale`.
    *   Adicionar `compute_linked_gain(stems: Dict[str, np.ndarray], ceiling: float = 0.966) -> tuple[float, float]` retornando `(gain_scale, linked_gain_db)` calculado exclusivamente sobre os 6 stems musicais.
    *   Adicionar `measure_alignment_lag(ref_stereo, test_stereo, max_lag_samples=2048) -> int` e `shift_audio_samples(audio, lag_samples) -> np.ndarray` para validar e corrigir deslocamentos inteiros antes da subtração de resíduo.
    *   Adicionar `compute_reconstruction_snr_db(reference, reconstructed) -> float` para telemetria objetiva da cama harmônica.

#### 4. `engine/maestro_engine/separation_worker.py` (Create)
*   **Type / Scope**: Python CLI Worker Subprocess (`python -m maestro_engine.separation_worker`)
*   **Proposed Changes**:
    *   Worker isolado invocado por estágio via subprocesso efêmero para executar `audio-separator` com: diretório persistente `--models-dir` (`MAESTRO_MODELS_DIR`), normalização interna desativada (`normalization_threshold` desabilitado / saída bruta float32 WAV), limite explícito de threads (`OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `torch.set_num_threads`) e emissão de progresso estruturado em JSON-lines no `stdout` (separando `downloading_model` de `separating`).
    *   Ao concluir cada estágio, o processo encerra e devolve 100% da RAM alocada pelo PyTorch/ONNX ao sistema operacional.

#### 5. `engine/maestro_engine/separation_backends.py` (Create)
*   **Type / Scope**: Python Backend Abstraction & Implementations
*   **Proposed Changes**:
    *   Definir exceções explícitas (`BackendUnavailableError`, `ModelDownloadError`, `SeparationCancelledError`, `SeparationOOMError`) e dataclasses `SeparationRequest`, `SeparationResult`, `BackendCapabilities` e o protocolo `SeparationBackend`.
    *   Implementar `LocalAudioSeparatorBackend`:
        *   Para `bs_roformer_cascade`: roda Estágio 1 (`model_bs_roformer_ep_317_sdr_12.9755.ckpt` -> `vocals`, `instrumental`) e Estágio 2 (`BS-Roformer-SW.ckpt` sobre `instrumental` -> `drums`, `bass`, `guitar`, `piano`) em subprocessos sequenciais via `subprocess.Popen` com monitoramento de `cancel_event` (`SIGTERM` -> `SIGKILL` no grupo de processos).
        *   Para `bs_roformer_sw`: roda passe único 6-stems (`BS-Roformer-SW.ckpt`) no mesmo worker.
        *   Valida alinhamento (`pad_or_trim` + `measure_alignment_lag`) e aplica conservação estrita `other = instrumental - drums - bass - guitar - piano` (em cascata) ou sobre a cama harmônica em passe único, registrando `harmonic_bed_snr_db` e `alignment_lag_samples`.
    *   Implementar `LocalDemucsBackend` (`htdemucs_6s`, `htdemucs`) e `LocalFastDspBackend` (`fast_dsp`) sob o mesmo protocolo `SeparationBackend`, removendo o fallback silencioso para `fast_dsp` em erros neurais.
    *   Expor `resolve_models_dir() -> Path` (usando `MAESTRO_MODELS_DIR` ou `~/.maestro_vs/models`, nunca `/tmp`) e `get_backend_capabilities() -> dict` para `/api/health`.

#### 6. `engine/maestro_engine/separator.py` (Modify)
*   **Type / Scope**: Python Facade / Backward Compatibility Layer
*   **Proposed Changes**: Delegar `separate_stems(...)` para `separation_backends.py`, re-exportar `STEM_ORDER` / `STEM_METADATA` de `stems_catalog.py`, adicionar `is_audio_separator_available()`, aceitar `cancel_event` opcional e propagar falhas neurais explicitamente em vez de degradar silenciosamente para `fast_dsp`.

#### 7. `engine/maestro_engine/tempo_quantizer.py` (Modify)
*   **Type / Scope**: Python Tempo Analysis & Smart RubberBand R3 Bypass
*   **Proposed Changes**:
    *   Em `_fit_linear_beat_grid` e `analyze_tempo_regions`: quando uma música de região única apresentar alta coerência circular (`>= 0,68`) e resíduo mediano `< 28 ms` (e `force_single_bpm` não estiver setado), preservar o BPM fracionário nativo (`round(best_bpm, 2)`) como `target_bpm` da região (decisão `OQ2 = A`) em vez de arredondar para inteiro.
    *   Adicionar `should_bypass_quantization(analysis: TempoAnalysisResult, sr: int, max_drift_ms: float = 4.0) -> tuple[bool, float]` checando `len(analysis.regions) == 1` e o erro cumulativo máximo `max(|s_o - s_q|)` em todas as âncoras interiores de `timemap_pairs` (excluindo o par final de fechamento de compasso).
    *   Atualizar `quantize_stems` para retornar `(quantized_stems, QuantizationReport)` com `mode` (`"bypass_identity"` | `"rubberband_r3"` | `"librosa_fallback"`) e `max_drift_ms`; no modo `bypass_identity`, pular `_warp_audio_rubberband` preservando `origin_sample`, `prepend_silence(count_in_samples)`, fade-in de 10 ms do pickup e `pad_or_trim`.
    *   Ao salvar `in.wav` temporário para RubberBand, usar `save_audio_wav(..., bit_depth=32, peak_limit=False)` para não introduzir clamping antes do warp.

#### 8. `engine/maestro_engine/pipeline.py` (Modify)
*   **Type / Scope**: Python Pipeline Orchestration & Atomic Re-Separation
*   **Proposed Changes**:
    *   **Limpeza**: remover a segunda definição duplicada de `reanalyze_project_from_raw_stems()` (linhas 502–598) e extrair helper compartilhado `_render_and_commit_tracks(...)`.
    *   Adicionar `logging` estruturado em todas as etapas e substituir `except Exception: continue` em `list_projects()` por `migrate_project_map()` + `logging.warning(...)`.
    *   Materializar um WAV PCM canônico float32 (`canonical_44k1_f32.wav`) a partir de `full_audio` como entrada única de `separate_stems(...)`.
    *   Persistir `raw_stems/*.wav` em float 32-bit (`bit_depth=32, peak_limit=False`) e aplicar `compute_linked_gain` ao salvar `tracks/{stem}.wav` (PCM 24-bit com `gain_scale=G, peak_limit=False`), salvando `click` e `regencia` separadamente e gravando `ProcessingTelemetry` + `source_relpath` + `source_num_samples` em `project.json` via escrita atômica (`tmp` + `os.replace`).
    *   Implementar `reseparate_project(project_id, engine, base_dir, progress_cb, cancel_event) -> ProjectMap`: valida `source.*` e espaço livre em disco (`>= 1,5 GB`), separa em `staging/<job_id>/raw_stems`, re-aplica `build_quantized_grid_from_regions` + `quantize_stems` + `recompute_all_cue_times` preservando `regions`, `cues`, `click`, `regencia` e estados `muted`/`solo`/`default_volume`/`default_pan` das faixas, realiza swap atômico de diretórios e `project.json`, e limpa `staging/<job_id>/` em caso de erro ou cancelamento.

#### 9. `engine/maestro_engine/exporter.py` (Modify)
*   **Type / Scope**: Python Multitrack Exporter
*   **Proposed Changes**: Importar `CANONICAL_STEMS` e `EXPORT_FILE_NAMING` de `stems_catalog.py`; aplicar `compute_linked_gain` nos stems musicais exportados após `track_gains` (evitando clamping independente por faixa ao gravar `04_Bateria.wav`..`09_Outros.wav`) e incluir `processing_telemetry` em `mapa_vs.json`.

#### 10. `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: FastAPI API, Concurrency Queue, Project Locks & Cancel Endpoints
*   **Proposed Changes**:
    *   Adicionar semáforo/fila FIFO local `NEURAL_JOB_SEMAPHORE = threading.Semaphore(1)` para jobs neurais, dicionário de locks por `project_id` (retornando HTTP `409 Conflict` em mutações concorrentes) e mapa `JOB_CANCEL_EVENTS: Dict[str, threading.Event]`.
    *   Adicionar endpoints:
        *   `POST /api/projects/{project_id}/reseparate` (assíncrono, retorna `{job_id, project_id}`).
        *   `POST /api/jobs/{job_id}/cancel` (aciona `cancel_event`, marca status `"cancelled"`).
        *   `GET /api/jobs` (retorna jobs ativos/recentes para recuperação após reload da página).
    *   Ampliar `/api/health` (retrocompatível) com `audio_separator_available`, `device`, `models_dir`, `cached_models` e `active_backend`.
    *   Adicionar `logging` estruturado com `job_id`/`project_id` e traceback completo nas exceções de background.

#### 11. `engine/requirements.txt` (Modify)
*   **Type / Scope**: Python Dependencies
*   **Proposed Changes**: Documentar/fixar instalação opcional CPU-safe de `audio-separator` (ex.: `audio-separator>=0.40.0` + `onnxruntime` compatível com `torch` CPU wheel index e Python 3.12) sem forçar download de pacotes CUDA em máquinas CPU-only.

#### 12. `frontend/src/types.ts` (Modify)
*   **Type / Scope**: TypeScript Domain & API Contracts
*   **Proposed Changes**: Adicionar `"bs_roformer_cascade"` e `"bs_roformer_sw"` a `SeparationEngine`, adicionar `ProcessingTelemetry` e campos opcionais em `ProjectMap`, `JobProgress` (`sub_stage`, `device`, `cancellable`, `started_at`, `"cancelled"`) e `HealthInfo` (`audio_separator_available`, `device`, `models_dir`, `cached_models`, `active_backend`).

#### 13. `frontend/src/api.ts` (Modify)
*   **Type / Scope**: Frontend HTTP Client
*   **Proposed Changes**: Adicionar `fetchActiveJobs()`, `cancelJob(jobId)` e `reseparateProject(projectId, engine)`.

#### 14. `frontend/src/components/ImportModal.tsx` (Modify)
*   **Type / Scope**: React Import & Engine Selection UI
*   **Proposed Changes**:
    *   Corrigir o bug de inicialização preso em `fast_dsp` sincronizando o motor padrão em `useEffect` quando `health` carrega (sem sobrescrever escolha manual do usuário).
    *   Atualizar a faixa de status e o seletor de motor para perfis claros em português (`Estúdio SOTA — 2 Estágios (BS-RoFormer)`, `SOTA 6 Stems Rápido (BS-RoFormer-SW)`, `Legado (Demucs 6 Stems)`, `Preview Rápido (DSP)`), exibindo badge de dispositivo (`CPU`/`GPU`), estado do cache de pesos (`Pronto offline` vs. `Download único na 1ª execução`) e nota explícita de que o botão Demo usa `fast_dsp`.

#### 15. `frontend/src/components/ProcessingView.tsx` (Modify)
*   **Type / Scope**: React Job Progress & Cancellation Modal
*   **Proposed Changes**: Exibir badge de dispositivo (`CPU`/`GPU`), sub-fase atual (download de modelo vs. estágio 1 vocal vs. estágio 2 instrumental vs. quantização), contador de tempo decorrido, mensagem diferenciada para re-separação (reforçando que regiões e cues serão preservados), botão **Cancelar** conectado a `POST /api/jobs/{job_id}/cancel` e mensagens de erro acionáveis.

#### 16. `frontend/src/components/TopTransportBar.tsx` & `frontend/src/App.tsx` (Modify)
*   **Type / Scope**: React Studio Shell, Re-Separation Trigger & Job Recovery
*   **Proposed Changes**:
    *   Exibir no cabeçalho/estúdio qual motor gerou o projeto atual e adicionar ação **Re-separar Stems** (com confirmação indicando que regiões, cues e mixer serão preservados; bloqueada com aviso se houver rascunhos não salvos em regiões/cues).
    *   Em `App.tsx`: consultar `GET /api/jobs` no boot para recuperar jobs ativos após `F5`; limitar falhas consecutivas do poller (ex.: 5 erros ou `404`) exibindo erro acionável em vez de loop infinito; preservar `mixStates` ao recarregar o projeto após re-separação.

#### 17. `frontend/src/components/RegionInspector.tsx` (Modify)
*   **Type / Scope**: React Tempo Region Inspector
*   **Proposed Changes**: Exibir badge real de quantização vindo de `project.processing_telemetry.quantization_mode` (`Original · Bypass zero-warp` vs. `Quantizado · RubberBand R3`), atualizar texto explicativo estático (que hoje sempre afirma uso de RubberBand R3) e alinhar precisão decimal de `target_bpm` com `original_bpm` para suportar BPM fracionário nativo (`OQ2 = A`).

#### 18. `engine/tests/test_pipeline.py` & `engine/tests/test_separation_pipeline.py` (Modify / Create)
*   **Type / Scope**: Python Automated Test Suite (Mocked CI + Slow Benchmark Marker)
*   **Proposed Changes**:
    *   Criar `engine/tests/test_separation_pipeline.py` com testes rápidos (backend mockado) cobrindo: (a) conservação estrita `other = instrumental - drums - bass - guitar - piano` com SNR `>= 80 dB` em float32 e após ganho vinculado `G`, (b) alinhamento e correção de lag inteiro, (c) bypass zero-warp de RubberBand R3 quando `max_drift_ms <= 4 ms` (com spy garantindo que `_warp_audio_rubberband` não é chamado, mantendo `origin_sample` e `count_in`) vs. ativação do R3 quando drift > 4 ms, (d) migração retrocompatível de `project.json` legado (`schema_version = 1`), (e) re-separação atômica preservando `regions`, `cues`, `click`, `regencia` e rollback intacto em falha/cancelamento injetado, (f) HTTP `409 Conflict` em mutação concorrente e ausência de fallback silencioso para `fast_dsp`.
    *   Adicionar script de benchmark opt-in (`engine/scripts/benchmark_stems.py`, fora do CI padrão) para medir tempo de execução, RSS de pico, SNR da cama harmônica e vazamento vocal/bateria em `vs_de1929b838` (alimentando o gate empírico `OQ4`).

#### 19. `README.md` (Modify)
*   **Type / Scope**: Project Documentation
*   **Proposed Changes**: Documentar instalação do `audio-separator` (CPU vs. GPU), variável `MAESTRO_MODELS_DIR`, requisito de internet apenas na primeira execução para cache dos checkpoints `BS-RoFormer`, comportamento do ganho vinculado anti-clipping e do bypass zero-warp de RubberBand R3.

### Verification Plan

*   **Build & Typecheck (Frontend)**:
    *   `export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend run build` (`tsc -b && vite build` deve concluir com código `0`).
*   **Testes Automatizados (Motor Python — CI rápido com backend mockado)**:
    *   `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_pipeline.py engine/tests/test_separation_pipeline.py` — 100% dos testes passando, cobrindo:
        1. Conservação de soma da cama harmônica (`max(|(guitar + piano + other) - backing_bed|) <= -80 dBFS` em float32 e pós-ganho vinculado).
        2. Bypass R3 (erro `<= 4 ms` → `quantization_mode == "bypass_identity"`, null test `<= -110 dBFS` contra raw stem alinhado; erro `> 4 ms` → `"rubberband_r3"`).
        3. Migração de `project.json` v1 (`htdemucs_6s` / `fast_dsp`) sem perda de projetos em `list_projects()`.
        4. Re-separação atômica + rollback intacto em erro/cancelamento + lock `409 Conflict` + zero fallback silencioso para `fast_dsp`.
*   **Benchmark Empírico & Envelope de Hardware (Ryzen 7 5700U — opt-in real)**:
    *   Executar `engine/scripts/benchmark_stems.py` sobre `vs_de1929b838` (`Marcos & Belutti - Então Foge`, 87,0 BPM):
        1. Verificar pico de RAM RSS do worker `< 8 GiB` e devolução completa de RAM entre Estágio 1 e Estágio 2.
        2. Confirmar `quantization_mode == "bypass_identity"` (tempo de quantização `< 2 s`) e `alignment_lag_samples == 0`.
        3. Comparar SNR de soma, energia de vazamento vocal/bateria na cama `guitar + piano + other` e validação auditiva A/B no navegador (`vocals`/`drums`/`bass` mutados) contra o baseline atual (`htdemucs_6s`, `12,2 dB`).
*   **Verificação E2E no Navegador (`http://127.0.0.1:5173`)**:
    *   Validar `ImportModal` carregando o perfil SOTA corretamente após `/api/health`, `ProcessingView` exibindo download/estágio/cancelamento, recuperação de job após `F5`, ação **Re-separar Stems** em projeto existente e indicador `Bypass · Original` em `RegionInspector`.

--------------------------------------------------------------------------------

*Drafted with EGM*
