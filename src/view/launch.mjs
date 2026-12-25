import { READER_MARK } from "#core/language";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detachedEnvironment } from "#core/process-table";
import { t } from "#core/texts";
import { clearView, openView, processAlive, registerView } from "#runtime/view-registry";
import { startViewServer } from "#view/server";

/**
 * El ciclo de vida de la vista abierta (L1, 22.2.0): lanzarla, servirla y
 * pararla. Hasta 22.1.0 `nilo view` sólo servía en primer plano hasta Ctrl+C:
 * quien no tenía cómo dejar un proceso en segundo plano (el propietario en su
 * terminal) no tenía un comando que la dejara abierta, ni uno que la cerrara,
 * aunque el registro (`view.json`) ya sabía qué proceso la servía.
 *
 * - `foregroundView` sirve en este proceso: la abierta si la hay, o una nueva
 *   que registra, hasta SIGINT o SIGTERM.
 * - `launchView` arranca `nilo view --foreground` desacoplado, espera la línea
 *   que imprime al escuchar y vuelve con su URL; el proceso sigue sirviendo.
 * - `stopView` termina el proceso del registro y quita el registro.
 *
 * Las tres preguntan al registro: una sola fuente de qué vista está abierta.
 */

const BIN = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));

/**
 * Por SSH, la dirección es del servidor y no abre en el navegador de quien mira:
 * cómo traerla a su equipo. No se adivina el destino: es el que escribe para conectarse.
 */
export function remoteHelp(url, env = process.env) {
  if (!env.SSH_CONNECTION && !env.SSH_TTY) return {};
  const { port } = new URL(url);
  return { remote: t`Estás conectado por SSH y esta dirección es del servidor. En tu equipo, en otra terminal: ssh -N -L ${port}:127.0.0.1:${port} USUARIO@SERVIDOR (lo mismo que escribes para conectarte), y abre http://127.0.0.1:${port}/. En VS Code o Cursor conectados por SSH, basta con reenviar el puerto ${port} en la pestaña «Puertos».` };
}

/** Sirve la vista en este proceso. `report` recibe una vez lo que se imprime; vuelve cuando la vista se cierra. */
export async function foregroundView(root, { port = null, open, report }) {
  const existing = await openView(root);
  if (existing) { report({ url: existing.url, reused: true, pid: existing.pid, ...remoteHelp(existing.url), browser: await open(existing.url) }); return; }
  const view = await startViewServer({ project: root, port });
  await registerView(root, { url: view.url });
  const slow = view.live.watching();
  report({ url: view.url, reused: false, pid: process.pid, stop: t("Ctrl+C o nilo view --stop la cierran"), ...(slow ? { notice: slow.message } : {}), ...remoteHelp(view.url), browser: await open(view.url) });
  await new Promise((resolve) => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
  await view.close();
  await clearView(root);
}

/** Lo primero que imprime el proceso lanzado: su JSON. Si termina antes, su error. */
function firstReport(child) {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      try { resolve(JSON.parse(out)); } catch { /* el JSON aún no está entero */ }
    });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(t`VIEW-LAUNCH-FAILED: la vista terminó (${code}) antes de escuchar${err.trim() ? `: ${err.trim()}` : ""}`)));
  });
}

/**
 * Deja la vista sirviendo en su propio proceso y vuelve con su URL. Si ya hay
 * una abierta de esta raíz, la reutiliza. El navegador lo abre quien lanza: el
 * proceso desacoplado no tiene escritorio que elegir.
 */
export async function launchView(root, { port = null, open, bin = BIN } = {}) {
  const existing = await openView(root);
  if (existing) return { url: existing.url, reused: true, pid: existing.pid, ...remoteHelp(existing.url), browser: await open(existing.url) };
  const args = [bin, "view", "--foreground", "--no-open", "--project", root, ...(Number.isInteger(port) ? ["--port", String(port)] : [])];
  const child = spawn(process.execPath, args, { detached: true, env: { ...detachedEnvironment(), [READER_MARK]: "owner" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const started = await firstReport(child);
  child.removeAllListeners("exit");
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  return { url: started.url, reused: started.reused === true, pid: started.pid ?? child.pid, stop: t("nilo view --stop la cierra"), ...(started.notice ? { notice: started.notice } : {}), ...remoteHelp(started.url), browser: await open(started.url) };
}

const STOP_POLL_MS = 50;
const STOP_LIMIT_MS = 5_000;

/**
 * Termina la vista abierta de esta raíz. El proceso no es hijo de quien la para,
 * así que su final sólo se observa preguntando si sigue vivo; se pregunta hasta
 * un límite y se dice si terminó. En Windows terminar no deja al proceso quitar
 * su registro: lo quita quien para, sólo si sigue siendo de ese proceso.
 */
export async function stopView(root, { limitMs = STOP_LIMIT_MS } = {}) {
  const existing = await openView(root);
  if (!existing) return { stopped: false, reason: t("no hay una vista abierta de este proyecto") };
  try { process.kill(existing.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  const deadline = Date.now() + limitMs;
  while (processAlive(existing.pid) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, STOP_POLL_MS); });
  await clearView(root, existing.pid);
  return { stopped: true, url: existing.url, pid: existing.pid, exited: !processAlive(existing.pid) };
}
