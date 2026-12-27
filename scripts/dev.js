const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const isWin = process.platform === "win32";

function resolvePython() {
  const venvPy = isWin
    ? path.join(rootDir, "engine", ".venv", "Scripts", "python.exe")
    : path.join(rootDir, "engine", ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  return isWin ? "python" : "python3";
}

function waitForHttp(url, timeoutMs = 45000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) {
          resolve();
        } else {
          retry();
        }
      });
      req.on("error", retry);
      req.setTimeout(1500, () => {
        req.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timeout aguardando ${url}`));
      } else {
        setTimeout(attempt, 450);
      }
    };
    attempt();
  });
}

const children = [];
function shutdown() {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function main() {
  const pyBin = resolvePython();
  const engineDir = path.join(rootDir, "engine");

  console.log("[MaestroVS] Iniciando motor de áudio Python...");
  const engineProc = spawn(pyBin, ["-m", "maestro_engine.server"], {
    cwd: engineDir,
    env: { ...process.env, PYTHONPATH: engineDir, MAESTRO_PORT: "8765" },
    stdio: "inherit",
  });
  children.push(engineProc);

  console.log("[MaestroVS] Iniciando interface React/Vite...");
  const npmCmd = isWin ? "npm.cmd" : "npm";
  const viteProc = spawn(npmCmd, ["--prefix", "frontend", "run", "dev"], {
    cwd: rootDir,
    env: process.env,
    stdio: "inherit",
  });
  children.push(viteProc);

  await Promise.all([
    waitForHttp("http://127.0.0.1:8765/api/health"),
    waitForHttp("http://127.0.0.1:5173"),
  ]);

  console.log("[MaestroVS] Abrindo janela Desktop (Electron)...");
  const electronBin = path.join(
    rootDir,
    "node_modules",
    ".bin",
    isWin ? "electron.cmd" : "electron"
  );
  const electronProc = spawn(electronBin, ["."], {
    cwd: rootDir,
    env: { ...process.env, MAESTRO_DEV_URL: "http://127.0.0.1:5173" },
    stdio: "inherit",
  });
  children.push(electronProc);

  electronProc.on("exit", shutdown);
}

main().catch((err) => {
  console.error("[MaestroVS] Erro ao iniciar:", err.message);
  shutdown();
});
