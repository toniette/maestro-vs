$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Host "ERRO: Python não encontrado. Instale Python 3.10+ em https://www.python.org/downloads/" -ForegroundColor Red
    exit 1
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ERRO: Node.js não encontrado. Instale Node.js 20+ em https://nodejs.org/" -ForegroundColor Red
    exit 1
}
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    Write-Host "AVISO: ffmpeg não encontrado no PATH. Recomenda-se instalar: winget install Gyan.FFmpeg" -ForegroundColor Yellow
}

$VenvDir = Join-Path $RootDir "engine\.venv"
$VenvPip = Join-Path $VenvDir "Scripts\pip.exe"

if (-not (Test-Path $VenvDir)) {
    Write-Host "[1/3] Criando ambiente Python e instalando motor de áudio..." -ForegroundColor Cyan
    python -m venv $VenvDir
    & $VenvPip install --upgrade pip -q
    & $VenvPip install -r (Join-Path $RootDir "engine\requirements.txt")
    Write-Host "Instalando PyTorch (CPU) + Demucs para separação de 6 stems..." -ForegroundColor Cyan
    try {
        & $VenvPip install --extra-index-url https://download.pytorch.org/whl/cpu torch torchaudio demucs
    } catch {
        Write-Host "AVISO: Demucs opcional não instalado; o app usará o motor DSP rápido automaticamente." -ForegroundColor Yellow
    }
}

if (-not (Test-Path (Join-Path $RootDir "node_modules"))) {
    Write-Host "[2/3] Instalando Electron e dependências desktop..." -ForegroundColor Cyan
    npm install
}
if (-not (Test-Path (Join-Path $RootDir "frontend\node_modules"))) {
    Write-Host "[2/3] Instalando dependências da interface React..." -ForegroundColor Cyan
    npm --prefix frontend install
}

Write-Host "[3/3] Abrindo MaestroVS Desktop..." -ForegroundColor Green
npm run electron:dev
