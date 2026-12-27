# MaestroVS — Estúdio Desktop de VS Multipista, Click & Regência

Software desktop multiplataforma (**Windows / macOS / Linux**) construído com **Electron + React/TypeScript + Motor de Áudio Python** para transformar qualquer música em uma versão **VS (Multipista)** pronta para palco ou DAW.

## Principais Recursos

- **Separação de Stems por Instrumento (6 faixas)**:
  - **Demucs (`htdemucs_6s` / `htdemucs`)**: Bateria, Baixo, Guitarra/Violão, Teclado/Piano, Voz e Metais/Synths/Outros.
  - **DSP Rápido (`fast_dsp`)**: modo instantâneo em CPU para testes e pré-visualizações.
- **Mapa de Regiões de Andamento & Quantização por Região**:
  - Detecta variações reais de BPM entre regiões da música usando segmentação ótima por Programação Dinâmica (suporta quedas/subidas de andamento no meio da música).
  - **Quantiza cada região para um BPM fixo** com o motor **RubberBand R3 (`--timemap`)**, mantendo fase idêntica entre todos os 6 stems sem alterar a afinação (pitch).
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
# Para separação neural Demucs (CPU):
pip install --extra-index-url https://download.pytorch.org/whl/cpu torch torchaudio demucs
```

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

## Rodar Testes Automatizados do Motor de Áudio

```bash
PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_pipeline.py
```
