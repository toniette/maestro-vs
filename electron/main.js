const { app, BrowserWindow, dialog, ipcMain, session, shell } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const http = require("http");

const ENGINE_PORT = Number(process.env.MAESTRO_PORT || 8765);
const ENGINE_URL = `http://127.0.0.1:${ENGINE_PORT}`;
const DEV_URL = process.env.MAESTRO_DEV_URL || "";
const LOCAL_TOKEN = process.env.MAESTRO_LOCAL_TOKEN || crypto.randomBytes(32).toString("hex");
const ALLOWED_EXTERNAL_HOSTS = new Set(["accounts.google.com", "colab.research.google.com"]);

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
      MAESTRO_LOCAL_TOKEN: LOCAL_TOKEN,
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

function isAllowedAppOrigin(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const engineOrigin = new URL(ENGINE_URL).origin;
    if (u.origin === engineOrigin) return true;
    if (DEV_URL) {
      const devOrigin = new URL(DEV_URL).origin;
      if (u.origin === devOrigin) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isPermissionAllowed(permission, requestingOrigin, details) {
  if (!isAllowedAppOrigin(requestingOrigin)) return false;
  if (permission === "midi") return true;
  if (permission === "midiSysex") return false;
  if (permission === "media" || permission === "audioCapture") {
    const mediaTypes = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    if (mediaTypes.includes("video")) return false;
    return true;
  }
  return false;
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
      backgroundThrottling: false,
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

const MT_AUDIO_EXTS = new Set([".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aiff", ".aif"]);
const MT_JUNK_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

function readZipCentralDirectoryNames(zipPath) {
  const stat = fs.statSync(zipPath);
  const tailSize = Math.min(stat.size, 65557);
  const fd = fs.openSync(zipPath, "r");
  try {
    const tailBuf = Buffer.alloc(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, stat.size - tailSize);
    let eocdOffset = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new Error(`O arquivo ${path.basename(zipPath)} não é um ZIP válido.`);
    }
    const cdSize = tailBuf.readUInt32LE(eocdOffset + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdOffset + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > stat.size) {
      throw new Error(`O arquivo ${path.basename(zipPath)} usa formato ZIP64 ou está incompleto.`);
    }
    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);
    const entries = [];
    let pos = 0;
    while (pos + 46 <= cdSize && cdBuf.readUInt32LE(pos) === 0x02014b50) {
      const flagBits = cdBuf.readUInt16LE(pos + 8);
      const uncompSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const extAttr = cdBuf.readUInt32LE(pos + 38);
      const name = cdBuf.toString("utf8", pos + 46, pos + 46 + nameLen).replace(/\\/g, "/");
      pos += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith("/") || name.includes("__MACOSX/")) continue;
      const base = path.posix.basename(name);
      if (base.startsWith("._") || MT_JUNK_NAMES.has(base.toLowerCase())) continue;
      if (flagBits & 0x1) continue;
      const mode = (extAttr >>> 16) & 0o170000;
      if (mode === 0o120000) continue;
      const ext = path.posix.extname(base).toLowerCase();
      if (!MT_AUDIO_EXTS.has(ext)) continue;
      entries.push({ name, sizeBytes: uncompSize, sourcePath: zipPath, fromZip: true });
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function collectLocalPaths(paths) {
  const entries = [];
  const ignoredCount = { n: 0 };
  const walkDir = (dirPath, rootDir) => {
    for (const dirent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (dirent.isSymbolicLink() || dirent.name === "__MACOSX" || dirent.name.startsWith(".")) {
        ignoredCount.n += 1;
        continue;
      }
      const full = path.join(dirPath, dirent.name);
      if (dirent.isDirectory()) {
        walkDir(full, rootDir);
      } else if (dirent.isFile()) {
        const lower = dirent.name.toLowerCase();
        if (MT_JUNK_NAMES.has(lower) || lower.startsWith("._")) {
          ignoredCount.n += 1;
          continue;
        }
        const ext = path.extname(dirent.name).toLowerCase();
        if (!MT_AUDIO_EXTS.has(ext)) {
          ignoredCount.n += 1;
          continue;
        }
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        entries.push({ name: rel, sizeBytes: fs.statSync(full).size, sourcePath: full, fromZip: false });
      }
    }
  };
  for (const p of paths || []) {
    if (!p || !fs.existsSync(p)) continue;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkDir(p, p);
    } else if (st.isFile()) {
      const ext = path.extname(p).toLowerCase();
      if (ext === ".zip") {
        entries.push(...readZipCentralDirectoryNames(p));
      } else if (MT_AUDIO_EXTS.has(ext)) {
        entries.push({ name: path.basename(p), sizeBytes: st.size, sourcePath: p, fromZip: false });
      } else {
        ignoredCount.n += 1;
      }
    }
  }
  return { entries, ignoredCount: ignoredCount.n };
}

ipcMain.handle("maestro:pickMultitrackFiles", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Escolher faixas do VS Multipista ou arquivo ZIP",
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Áudio e ZIP", extensions: ["wav", "mp3", "flac", "m4a", "ogg", "aiff", "aif", "zip"] },
    ],
  });
  if (result.canceled || !result.filePaths.length) {
    return [];
  }
  return result.filePaths;
});

ipcMain.handle("maestro:pickMultitrackFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Escolher pasta com faixas do VS Multipista",
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths.length) {
    return [];
  }
  return result.filePaths;
});

ipcMain.handle("maestro:inspectMultitrackPaths", async (_evt, paths) => {
  return collectLocalPaths(paths);
});

ipcMain.handle("maestro:openFolder", async (_evt, folderPath) => {
  if (folderPath && fs.existsSync(folderPath)) {
    await shell.openPath(folderPath);
    return true;
  }
  return false;
});

ipcMain.handle("maestro:saveBackupZip", async (_evt, defaultName) => {
  const safeName = typeof defaultName === "string" && defaultName.trim()
    ? defaultName.trim()
    : "show.maestroshow.zip";
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Exportar pacote do show",
    defaultPath: safeName,
    filters: [{ name: "Pacote do show MaestroVS", extensions: ["zip"] }],
  });
  if (result.canceled || !result.filePath) {
    return null;
  }
  return result.filePath;
});

ipcMain.handle("maestro:pickBackupZip", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Importar pacote do show",
    properties: ["openFile"],
    filters: [{ name: "Pacote do show MaestroVS", extensions: ["zip"] }],
  });
  if (result.canceled || !result.filePaths.length) {
    return null;
  }
  return result.filePaths[0];
});

ipcMain.handle("maestro:getEngineUrl", () => ENGINE_URL);
ipcMain.handle("maestro:getLocalToken", () => LOCAL_TOKEN);
ipcMain.handle("maestro:openExternal", async (_evt, rawUrl) => {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (!ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    await shell.openExternal(parsed.toString());
    return true;
  } catch {
    return false;
  }
});

app.whenReady().then(async () => {
  if (session && session.defaultSession) {
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      return isPermissionAllowed(permission, requestingOrigin, details);
    });
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      const origin = (details && details.requestingUrl) || (wc && wc.getURL ? wc.getURL() : "");
      callback(isPermissionAllowed(permission, origin, details));
    });
  }
  await ensurePythonEngine();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

function requestEngineShutdown() {
  return new Promise((resolve) => {
    const req = http.request(
      `${ENGINE_URL}/api/shutdown`,
      {
        method: "POST",
        headers: {
          "X-Maestro-Local-Token": LOCAL_TOKEN,
          "Content-Length": "0",
        },
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve();
      }
    );
    req.on("error", () => resolve());
    req.on("timeout", () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}

let shutdownCompleted = false;
app.on("before-quit", (e) => {
  if (shutdownCompleted) return;
  e.preventDefault();
  shutdownCompleted = true;

  const finishShutdown = async () => {
    await requestEngineShutdown();
    if (engineProc) {
      engineProc.kill();
      engineProc = null;
    }
    app.quit();
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    let finished = false;
    const onceFinish = () => {
      if (finished) return;
      finished = true;
      void finishShutdown();
    };
    const timer = setTimeout(onceFinish, 500);
    ipcMain.once("maestro:flushStateDone", () => {
      clearTimeout(timer);
      onceFinish();
    });
    mainWindow.webContents.send("maestro:flushState");
    return;
  }

  void finishShutdown();
});
