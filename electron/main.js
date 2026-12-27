const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const http = require("http");

const ENGINE_PORT = Number(process.env.MAESTRO_PORT || 8765);
const ENGINE_URL = `http://127.0.0.1:${ENGINE_PORT}`;
const DEV_URL = process.env.MAESTRO_DEV_URL || "";

let mainWindow = null;
let engineProc = null;

function resolvePythonBinary() {
  const isWin = process.platform === "win32";
  const localVenv = isWin
    ? path.join(__dirname, "..", "engine", ".venv", "Scripts", "python.exe")
    : path.join(__dirname, "..", "engine", ".venv", "bin", "python");

  if (fs.existsSync(localVenv)) {
    return localVenv;
  }
  return isWin ? "python" : "python3";
}

function resolveEngineDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "engine");
  }
  return path.join(__dirname, "..", "engine");
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${ENGINE_URL}/api/health`, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensurePythonEngine() {
  if (await checkHealth()) {
    return;
  }

  const pyBin = resolvePythonBinary();
  const engineDir = resolveEngineDir();
  const projectsDir = path.join(app.getPath("userData"), "projects");
  fs.mkdirSync(projectsDir, { recursive: true });

  engineProc = spawn(pyBin, ["-m", "maestro_engine.server"], {
    cwd: engineDir,
    env: {
      ...process.env,
      PYTHONPATH: engineDir,
      MAESTRO_PORT: String(ENGINE_PORT),
      MAESTRO_PROJECTS_DIR: projectsDir,
    },
    stdio: "pipe",
  });

  engineProc.stdout.on("data", (d) => process.stdout.write(`[engine] ${d}`));
  engineProc.stderr.on("data", (d) => process.stderr.write(`[engine] ${d}`));

  // Wait up to 20s for FastAPI engine to come online
  for (let i = 0; i < 40; i++) {
    if (await checkHealth()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: "#0e1013",
    title: "MaestroVS · Estúdio Multipista, Click & Regência",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (DEV_URL) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadURL(ENGINE_URL);
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// Native desktop IPC handlers
ipcMain.handle("maestro:pickExportFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Escolher pasta para exportar WAVs Multipista do VS",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths.length) {
    return null;
  }
  return result.filePaths[0];
});

ipcMain.handle("maestro:openFolder", async (_evt, folderPath) => {
  if (folderPath && fs.existsSync(folderPath)) {
    await shell.openPath(folderPath);
    return true;
  }
  return false;
});

ipcMain.handle("maestro:getEngineUrl", () => ENGINE_URL);

app.whenReady().then(async () => {
  await ensurePythonEngine();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (engineProc) {
    engineProc.kill();
    engineProc = null;
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  if (engineProc) {
    engineProc.kill();
    engineProc = null;
  }
});
