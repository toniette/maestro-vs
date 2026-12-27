#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo "=========================================="
echo "  MaestroVS — Inicializador Local (Mac/Linux)"
echo "=========================================="

# Check Python & Node
command -v python3 >/dev/null 2>&1 || { echo "ERRO: python3 não encontrado. Instale Python 3.10+."; exit 1; }
command -v node >/dev/null 2>&1 || { echo "ERRO: node não encontrado. Instale Node.js 20+."; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "ERRO: npm não encontrado."; exit 1; }

# Warn if ffmpeg / rubberband missing (auto-install hint)
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "AVISO: ffmpeg não encontrado no PATH."
  if [[ "$(uname)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    echo "Instalando ffmpeg e rubberband via Homebrew..."
    brew install ffmpeg rubberband
  else
    echo "Instale com: sudo apt-get install -y ffmpeg rubberband-cli espeak-ng  (ou brew install ffmpeg rubberband)"
  fi
fi

# 1. Setup Python venv if missing
if [ ! -d "$ROOT_DIR/engine/.venv" ]; then
  echo "[1/3] Criando ambiente Python e instalando motor de áudio..."
  python3 -m venv "$ROOT_DIR/engine/.venv"
  "$ROOT_DIR/engine/.venv/bin/pip" install --upgrade pip -q
  "$ROOT_DIR/engine/.venv/bin/pip" install -r "$ROOT_DIR/engine/requirements.txt"
  echo "Instalando PyTorch (CPU) + Demucs para separação de 6 stems..."
  "$ROOT_DIR/engine/.venv/bin/pip" install --extra-index-url https://download.pytorch.org/whl/cpu torch torchaudio demucs || \
    echo "AVISO: Demucs opcional não instalado; o app usará o motor DSP rápido automaticamente."
fi

# 2. Install Node / Electron & Frontend deps if missing
if [ ! -d "$ROOT_DIR/node_modules" ]; then
  echo "[2/3] Instalando Electron e dependências desktop..."
  npm install
fi
if [ ! -d "$ROOT_DIR/frontend/node_modules" ]; then
  echo "[2/3] Instalando dependências da interface React..."
  npm --prefix "$ROOT_DIR/frontend" install
fi

# 3. Launch Desktop App (Electron + Python Engine + Vite)
echo "[3/3] Abrindo MaestroVS Desktop..."
npm run electron:dev
