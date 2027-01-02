# MaestroVS — Estúdio Desktop de VS Multipista, Click & Regência

Software desktop multiplataforma (**Windows / macOS / Linux**) construído com **Electron + React/TypeScript + Motor de Áudio Python** para transformar qualquer música em uma versão **VS (Multipista)** pronta para palco ou DAW.

## Principais Recursos

- **Separação de Stems SOTA (6 faixas) com Backend Plugável**:
  - **Estúdio SOTA — 3 Estágios (`bs_roformer_cascade`)**: cascata neural via `audio-separator` em subprocessos isolados — `bs_roformer_instrumental_resurrection_unwa.ckpt` (voz/instrumental) → `htdemucs_ft.yaml` (bateria/baixo/residual) → `BS-Roformer-SW.ckpt` sobre a cama harmônica, com conservação estrita (`other = harmonic_bed - guitar - piano`) e integridade verificada por SHA-256 nos 9 artefatos (`engine/scripts/pin_model_sha256.py`).
  - **Importação em Lote (Música(s) completa(s))**: envie vários arquivos de áudio de uma vez com configurações compartilhadas, desambiguação automática de títulos, validação prévia de fila/disco (`batch-preflight`), re-enfileiramento atômico ao final da fila em falhas transitórias e retry manual em caso de falha.
  - **Aceleração Gratuita na Nuvem (Google Colab + Drive REST `drive.file`)**: conecte sua conta Google pelo aplicativo e execute o notebook fino [notebooks/maestro_colab_worker.ipynb](notebooks/maestro_colab_worker.ipynb) em uma GPU T4 sem `drive.mount` FUSE. Arquivos de áudio trafegam em FLAC 24-bit dentro de `ZIP_STORED` e são apagados permanentemente via `files.delete()` ao terminar.
  - **SOTA Passe Único (`bs_roformer_sw`)**: 6 stems em uma passada via `BS-Roformer-SW.ckpt`.
  - **Legado (`htdemucs_6s` / `htdemucs`)** e **Preview Rápido (`fast_dsp`)**: opções mais leves para testes rápidos.
  - **Re-separação Atômica**: atualiza os stems de um projeto existente preservando regiões de andamento, cues de regência e estados de mixer.
  - **Integridade de Ganho**: intermediários float 32-bit sem clipping e ganho vinculado único aplicado nos 6 stems musicais ao salvar/exportar WAVs 16/24-bit.
- **Mapa de Regiões de Andamento & Bypass Zero-Warp / Quantização por Região**:
  - Detecta variações reais de BPM entre regiões da música usando estimador multi-lag harmônico com energia de bumbo e Programação Dinâmica.
  - **Bypass zero-warp em faixas de estúdio estáveis**: preserva o BPM fracionário nativo e pula o RubberBand R3 quando o drift cumulativo nas âncoras de compasso é `<= 4 ms` (transientes 100% originais).
  - **Quantiza cada região para um BPM fixo** com o motor **RubberBand R3 (`-3 -D --timemap`)** quando há variações de tempo ou edição manual de BPM.
  - Curva comparativa visual na timeline (**BPM Original vs. BPM Quantizado**).
  - Edição completa de regiões: alterar BPM alvo, fórmula de compasso (`4/4`, `3/4`, `6/8`, `2/4`, `5/4`), dividir região no compasso do playhead ou mesclar regiões e re-quantizar na hora.
- **Click Profissional Sincronizado**:
  - Segue automaticamente cada região de andamento e fórmula de compasso.
  - Pré-contagem configurável (`0`, `1` ou `2` compassos), subdivisões (`1/4`, `1/8`, `1/16`) e 4 timbres (*Ableton Woodblock*, *Digital Beep*, *Rimshot*, *Cowbell*).
- **Regência Automática & Editável em PT-BR**:
  - Detecta e anuncia antecipadamente: **Intro, Parte A, Parte B, Parte C, Refrão, Final, Entradas de instrumentos e voz (Entra banda, Entra bateria, Entra baixo, Entra voz), Solos, Viradas de bateria, Frases de instrumentos, Pausas/Breaks, Volta banda e Mudanças de andamento**.
  - Voz neural em Português (`edge-tts`: Antônio, Francisca, Fábio, Giovanna) com cache local e fallback 100% offline (`espeak-ng`).
  - Editor visual na timeline com inserção rápida de cues, prévia de voz e antecipação configurável em tempos.
- **Player Multipista & Exportação WAV Pronta para Palco**:
  - Mixer Web Audio sincronizado com Solo, Mute, Volume, Pan e preset **Split de Palco L/R** (`L = Click + Regência`, `R = VS`).
  - Exportação de **WAVs Multipista 16/24-bit (44.1 kHz / 48 kHz)** com comprimento idêntico amostra-a-amostra (`01_Click.wav`, `02_Regencia.wav`, `03_Click_e_Regencia.wav`, `04_Bateria.wav` ... `09_Outros.wav`, `10_VS_Mix_Sem_Click.wav` e `mapa_vs.json`).

## Pré-requisitos do Sistema

- **Python 3.10+**
- **Node.js 20+**
- **FFmpeg** e **RubberBand CLI** (`rubberband`) instalados no `PATH` (opcional: `espeak-ng` para síntese de voz 100% offline).

## Como Rodar em Desenvolvimento

### 1. Instalar dependências do motor Python
```bash
cd engine
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
# Para separação neural SOTA (BS-RoFormer) e Demucs em CPU:
pip install --extra-index-url https://download.pytorch.org/whl/cpu torch torchaudio demucs "audio-separator[cpu]"
# (Se houver GPU NVIDIA CUDA, use: pip install torch torchaudio demucs "audio-separator[gpu]")
# Variável opcional para definir onde os checkpoints são armazenados (padrão: ~/.maestro_vs/models):
export MAESTRO_MODELS_DIR="$HOME/.maestro_vs/models"
```

> **Cache de modelos e execução offline**: na primeira execução de `bs_roformer_cascade` ou `bs_roformer_sw` é necessária conexão com a internet para baixar os checkpoints (~1–2 GB no total) para `MAESTRO_MODELS_DIR`. Após o cache inicial, a separação roda 100% offline.

> **Nota sobre o "Ganho vinculado anti-clipping"**: todos os 6 stems musicais são salvos/exportados com um único fator de atenuação compartilhado (`linked_gain_db` registrado em `mapa_vs.json`) para evitar clipping digital sem quebrar o balanço original entre faixas.

### 2. Instalar dependências do Desktop & Frontend
```bash
npm install
npm --prefix frontend install
```

### 3. Executar como Aplicativo Desktop (Electron + Motor Python)
```bash
npm run electron:dev
```

## Empacotar Instaladores (Windows / macOS / Linux)

```bash
# Windows (.exe NSIS)
npm run dist:win

# macOS (.dmg arm64/x64)
npm run dist:mac

# Linux (.AppImage e .deb)
npm run dist:linux
```

## Acelerador na Nuvem (Google Colab)

### Uso (2 passos)
1. Clique em **Nuvem** na barra superior (ou no card dentro de **Nova Música VS**) e clique em **Conectar com Google**.
2. Clique em **Abrir acelerador no Google Colab**, selecione **T4 GPU** na mesma conta Google e execute a célula única.

O cache dos modelos ocupa cerca de **~2,5 GB** no Google Drive e pode ser removido pelo botão **Limpar espaço na nuvem (~2,5 GB)** mesmo com o Colab fechado. As músicas enviadas são excluídas permanentemente (`files.delete()`) ao concluir ou cancelar.

### Configuração OAuth para desenvolvimento/distribuição
Você pode salvar o JSON baixado do Google Cloud Console diretamente em `~/.maestro_vs/client_secret_*.json` (ou `~/.maestro_vs/google_oauth_client.json`) — o MaestroVS detecta automaticamente sem precisar reiniciar — ou definir variáveis de ambiente:
```bash
export MAESTRO_GOOGLE_CLIENT_ID="seu-client-id.apps.googleusercontent.com"
export MAESTRO_GOOGLE_CLIENT_SECRET="seu-client-secret"
# Opcional: URL alternativa para o notebook
export MAESTRO_COLAB_NOTEBOOK_URL="https://colab.research.google.com/..."
# Rollback instantâneo para modo 100% local
export MAESTRO_DISABLE_CLOUD_COLAB=1
```
O aplicativo usa apenas os escopos não restritos `drive.file` e `userinfo.email` (sem auditoria anual CASA Tier 2). Para distribuição pública acima de 100 usuários, conclua a **Google OAuth Brand Verification** no Google Cloud Console.

## Rodar Testes Automatizados do Motor de Áudio

```bash
PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_pipeline.py
```
