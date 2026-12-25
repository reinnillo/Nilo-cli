import { catalog, locale, t } from "../src/core/texts.mjs";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, screen, shell } from "electron";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";
import { guidedCliSource, inspectGuidedRequirements, installAgentCli, installGuidedCli } from "../src/install/guided.mjs";
import { AGENT_PROVIDERS, FIRST_REQUEST, providerOfKind } from "../src/install/agent-providers.mjs";
import { settleLanguage } from "../src/core/language.mjs";
import { VERSION } from "../src/core/version.mjs";
import { RECEIVER } from "../src/core/improve-ledger.mjs";
import { startViewServer } from "../src/view/server.mjs";
import { createInstallWorker, globalNiloRoot } from "./worker-client.mjs";
import { installerWindowSize } from "./window-size.mjs";
import { desktopPath, loginShellPath } from "./system-path.mjs";
import { launchAccountConnect, launchAgent } from "./agent-launch.mjs";

async function preparePath() {
  process.env.PATH = desktopPath({ platform: process.platform, path: process.env.PATH, home: homedir(),
    shellPath: process.platform === "win32" ? "" : await loginShellPath(),
    appData: process.env.APPDATA, programFiles: process.env.ProgramFiles });
}

let worker = null;
const installWorker = async () => worker ??= createInstallWorker({ packageRoot: await globalNiloRoot(),
  ...(app.isPackaged ? { workerPath: join(process.resourcesPath, "app.asar.unpacked", "desktop", "worker.mjs") } : {}) });
const sources = Object.freeze({
  node: "https://nodejs.org/en/download",
  nvm: "https://github.com/nvm-sh/nvm#installing-and-updating",
  ...Object.fromEntries(Object.values(AGENT_PROVIDERS).map(({ id, guide }) => [id, guide])),
  upgrade: "https://unpkg.com/nilo-cli@latest/docs/private-organization-updates.md",
});
let selectedProject = null;
let plannedProject = null;
let installedProject = null;
let view = null;
let applying = false;
let installingCli = false;

async function stopPreparation() {
  if (!applying || !worker) return false;
  const current = worker;
  await current.terminate();
  if (worker === current) worker = null;
  plannedProject = null;
  return true;
}

function registerActions(window) {
  const handle = (name, fn) => ipcMain.handle(name, async (event, ...args) => {
    try {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error(t("Origen no permitido"));
      return { ok: true, value: await fn(...args) };
    } catch (error) { return { ok: false, message: error.message, code: error.code ?? null }; }
  });
  handle("texts", () => ({ language: locale().slice(0, 2), entries: locale() === "es" ? [] : [...catalog("en", "desktop")] }));
  handle("requirements", async () => { await preparePath(); return inspectGuidedRequirements(); });
  handle("install-cli", async () => {
    const source = await guidedCliSource();
    // El detalle técnico del paquete local sólo lo ve quien prueba una versión antes de publicarla.
    const detail = source.kind === "tarball"
      ? t`Prueba previa: se instalará el paquete local ${source.spec} (SHA-256 ${source.sha256}) en lugar del publicado. Necesita conexión a internet.`
      : t`Nilo se descargará de su fuente oficial y quedará listo para tus proyectos. Si ya tenías Nilo, se actualizará a la versión ${VERSION}. Necesita conexión a internet y puede tardar un minuto.`;
    const answer = await dialog.showMessageBox(window, { type: "question", buttons: [t("Cancelar"), t("Instalar Nilo")], defaultId: 0, cancelId: 0,
      title: t("Instalar Nilo"), message: t("¿Instalar Nilo en este equipo?"), detail });
    if (answer.response !== 1) return null;
    installingCli = true;
    try { return await installGuidedCli({ source }); }
    finally { installingCli = false; }
  });
  handle("install-agent", async (id) => {
    const { label } = providerOfKind(id, "cli");
    const answer = await dialog.showMessageBox(window, { type: "question", buttons: [t("Cancelar"), t`Instalar ${label}`], defaultId: 0, cancelId: 0,
      title: t`Instalar ${label}`, message: t`¿Instalar ${label} en este equipo?`,
      detail: t`${label} se descargará de su fuente oficial. Después tendrás que iniciar sesión con tu cuenta; su uso puede tener costes o límites. Necesita conexión a internet y puede tardar unos minutos.` });
    if (answer.response !== 1) return null;
    installingCli = true;
    try { return await installAgentCli(id); }
    finally { installingCli = false; }
  });
  handle("source", async (name) => {
    if (!Object.hasOwn(sources, name)) throw new Error(t("Fuente desconocida"));
    await shell.openExternal(sources[name]);
  });
  handle("select-project", async () => {
    const result = await dialog.showOpenDialog(window, { properties: ["openDirectory", "createDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    if (worker) await worker.request("cancel");
    plannedProject = null;
    selectedProject = result.filePaths[0];
    return selectedProject;
  });
  handle("preview", async (scm) => {
    if (!selectedProject) throw new Error(t("Elige una carpeta"));
    if (!["auto", "none"].includes(scm)) throw new Error(t("Opción de control de versiones desconocida"));
    plannedProject = null;
    const plan = await (await installWorker()).request("preview", { project: selectedProject, scm: scm === "auto" ? undefined : "none" });
    plannedProject = plan.root;
    return plan;
  });
  handle("cancel-plan", async () => { plannedProject = null; if (worker) await worker.request("cancel"); });
  handle("confirm", async () => {
    const project = plannedProject;
    plannedProject = null;
    if (!worker || !project) throw new Error(t("Primero revisa un plan de instalación"));
    applying = true;
    try {
      const result = await worker.request("confirm");
      installedProject = project;
      return { operation: result.operation ?? "install" };
    } finally { applying = false; }
  });
  handle("cancel-current", () => stopPreparation());
  handle("copy-request", () => clipboard.writeText(FIRST_REQUEST));
  handle("copy-text", (text) => {
    if (typeof text !== "string" || text.length > 2000) throw new Error(t("Texto no admitido"));
    clipboard.writeText(text);
  });
  // Una app de escritorio se abre por su esquema de enlaces; la carpeta y la petición las elige el usuario en ella.
  handle("open-app", async (id) => {
    if (!installedProject) throw new Error(t("Primero prepara el proyecto"));
    await shell.openExternal(`${providerOfKind(id, "app").protocol}://`);
    return true;
  });
  handle("launch-agent", async (provider) => {
    if (!installedProject) throw new Error(t("Primero prepara el proyecto"));
    return launchAgent({ provider, project: installedProject });
  });
  handle("connect-account", async (provider, name) => {
    if (!installedProject) throw new Error(t("Primero prepara el proyecto"));
    return launchAccountConnect({ provider, name, project: installedProject });
  });
  // Ayudar a mejorar Nilo (TL1, 1.8.0): sin respuesta, lo que se enseña; null si no hay quien lo reciba.
  handle("improve", async (answer = null) => {
    if (!RECEIVER) return null;
    const { answerImprove, improveStatus } = await import("../src/runtime/improve.mjs");
    if (answer !== null) return answerImprove({ answer: answer === true ? "accepted" : "later" });
    const { status, shipment } = await improveStatus();
    return status === "unanswered" ? { receiver: { name: RECEIVER.name, notice: RECEIVER.notice }, shipment } : null;
  });
  handle("finish", () => { setImmediate(() => window.close()); });
  handle("open-view", async () => {
    if (!installedProject) throw new Error(t("Primero prepara el proyecto"));
    if (!view) view = await startViewServer({ project: installedProject });
    await shell.openExternal(view.url);
  });
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { if (view) void view.close(); if (worker) void worker.close(); });
app.whenReady().then(async () => {
  settleLanguage();
  Menu.setApplicationMenu(null);
  await preparePath();
  const window = new BrowserWindow({ ...installerWindowSize(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize),
    backgroundColor: "#f8f5fc", title: t("Nilo – Instalador"),
    webPreferences: { preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  registerActions(window);
  window.on("close", (event) => {
    if (installingCli) {
      event.preventDefault();
      void dialog.showMessageBox(window, { type: "info", buttons: [t("Entendido")], message: t("La instalación de Nilo sigue en curso"),
        detail: t("Espera a que termine para comprobar el resultado antes de cerrar el instalador.") });
      return;
    }
    if (!applying) return;
    event.preventDefault();
    void dialog.showMessageBox(window, { type: "warning", buttons: [t("Seguir preparando"), t("Detener y cerrar")], defaultId: 0, cancelId: 0,
      message: t("La preparación está en curso"), detail: t("Si la detienes, pueden quedar cambios parciales en la carpeta. Revísalos antes de volver a intentarlo.") })
      .then(async ({ response }) => { if (response === 1) { await stopPreparation(); window.close(); } })
      .catch((error) => dialog.showErrorBox(t("No se pudo detener la preparación"), error.message));
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  await window.loadFile(fileURLToPath(new URL("./index.html", import.meta.url)));
}).catch((error) => { dialog.showErrorBox(t("No se pudo abrir Nilo"), error.message); app.quit(); });
