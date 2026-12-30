import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { ownerHome } from "#core/paths";
import { resolveExecutable } from "#core/system";
import { t } from "#core/texts";

/**
 * Una orden delicada que Codex le pregunta al propietario en su ventana (CD2, 1.8.6).
 *
 * El hook de Codex no sabe preguntar, pero sí cambiar la orden: la guarda aquí y pone
 * en su lugar `nilo delicate:run ID 'la orden'`, la única con una regla `prompt`
 * (`#agents/codex-rules`). Con el sí, Codex la lanza y Nilo corre la original. Vale lo
 * que apuntó el hook, una vez, y la carpeta es del equipo: el agente encerrado no
 * escribe en ella, y escribir la orden a mano se lo niega `#agents/tool-policy`.
 *
 * Que haya una regla no prueba que Codex pregunte: si no entiende la orden no le aplica
 * ninguna, y corre. Por eso sólo se hace lo que consta que Codex fue a preguntar
 * (`asked_at`, que apunta `PermissionRequest`); si no consta, no se hace nada y la
 * siguiente vez el permiso se pide en el Human-Gate.
 *
 * Aun con el sí, Codex encerrado la corre dentro. Entonces no puede gastar el permiso:
 * lo dice (`CONFINED`), y `#agents/codex-after` apunta que ya se contestó. Al
 * repetirla pidiendo salir del encierro no se pregunta otra vez.
 */
export const ASKED_ORDER = "delicate:run";

const KEEP_MS = 24 * 60 * 60_000;
const APPROVED_MS = 15 * 60_000;
/** Más larga no se leería entera en la ventana de Codex, ni cabe con seguridad en una línea de Windows. */
const MAX_SHOWN = 1_500;
const CONFINED = "NILO-ORDER-CONFINED";
const UNASKED = "DELICATE-UNASKED";
/** Empieza por letra: en Windows, Codex no entiende una orden con una palabra que empieza por cifra y sigue con letras, y no le aplica sus reglas. */
const ID = "o[0-9a-f]{15}";

const folder = (env) => join(ownerHome(env), "delicate-orders");
const pathOf = (id, env) => join(folder(env), `${id}.json`);
/** La orden puede llevar una clave escrita: sólo la lee su dueño, y se borra al usarla. */
async function writeOrder(id, order, env) {
  await writeJsonAtomic(pathOf(id, env), order);
  if (process.platform !== "win32") await chmod(pathOf(id, env), 0o600);
}
const readOrder = (path) => readJson(path).catch((error) => { if (error.code === "ENOENT") return null; throw error; });

/** ¿La lleva esta orden, venga como venga escrita? */
export const namesAskedOrder = (command) => /\bnilo\b[^;&|\n]*\bdelicate:run\b/.test(command);
/** El id de una orden que escribió el hook, entera y sin nada más; `null` si no lo es. */
export const askedOrderId = (command) => new RegExp(`^nilo ${ASKED_ORDER} (${ID}) '[^'\\n]*'$`).exec(String(command ?? "").trim())?.[1] ?? null;

/**
 * La orden como se lee en la pregunta: en una línea y sin nada que alguna shell trate aparte dentro de comillas simples. Es
 * sólo para leerla: la que corre es la guardada. Los símbolos se cambian por otros que se ven igual.
 */
const legible = (shown) => shown.trim().replace(/\s*\r?\n\s*/g, " ⏎ ").replace(/['‘’‚‛`]/g, "′").replace(/["“”„]/g, "″").replaceAll("%", "％").replace(/[\u0000-\u001f\u007f]/g, " ");

async function sweep(directory) {
  for (const name of await readdir(directory).catch(() => [])) {
    const path = join(directory, name);
    try { if (Date.now() - (await stat(path)).mtimeMs > KEEP_MS) await rm(path, { force: true }); } catch { /* otro la está usando */ }
  }
}

/** Guarda `command` y devuelve la orden de Nilo que la lleva, o `null` si no cabe entera en la pregunta o Codex ya la corrió sin preguntar. */
export async function askedOrder(command, { shown = command, cwd, sessionId = null, env = process.env }) {
  const text = legible(shown);
  if (text.length > MAX_SHOWN) return null;
  // La misma orden en la misma conversación y carpeta es la misma pregunta: si ya se contestó, no se repite.
  const id = `o${sha256({ command, cwd, sessionId }).slice(0, 15)}`;
  await mkdir(folder(env), { recursive: true, mode: 0o700 });
  await sweep(folder(env));
  const known = await readOrder(pathOf(id, env));
  if (known?.unasked) return null;
  // Cada vez se vuelve a preguntar: lo que se preguntó antes y no se hizo no cuenta como preguntado ahora.
  await writeOrder(id, { command, cwd, session_id: sessionId, at: new Date().toISOString(), ...(known?.approved_at ? { approved_at: known.approved_at } : {}) }, env);
  return `nilo ${ASKED_ORDER} ${id} '${text}'`;
}

/** Codex va a preguntar por ella: consta. Devuelve si el propietario ya contestó que sí y sigue sin usarse, y entonces no hace falta. */
export async function noteAsked(id, { env = process.env, now = Date.now() } = {}) {
  const order = await readOrder(pathOf(id, env));
  if (!order) return false;
  await writeOrder(id, { ...order, asked_at: new Date(now).toISOString() }, env);
  return Boolean(order.approved_at) && now - Date.parse(order.approved_at) < APPROVED_MS;
}

/**
 * Lo que una de estas órdenes no pudo apuntar por correr encerrada, apuntado desde el hook, que corre fuera: que le dijeron que
 * sí y no se hizo, para cuando la repitan, o que Codex no la preguntó, para pedirlo aparte.
 */
export async function noteOutcome(command, output, { env = process.env } = {}) {
  const id = askedOrderId(command);
  const order = id ? await readOrder(pathOf(id, env)) : null;
  if (!order) return;
  if (order.asked_at && output.includes(`${CONFINED} ${id}`)) await writeOrder(id, { ...order, approved_at: new Date().toISOString() }, env);
  else if (!order.asked_at && output.includes(UNASKED)) await writeOrder(id, { ...order, unasked: true }, env);
}

/** La shell con que corre la original: la que usa Codex, que es la del usuario; en Windows, PowerShell. */
async function shellFor(env) {
  if (process.platform === "win32") {
    for (const name of ["pwsh", "powershell"]) {
      const file = await resolveExecutable(name, env).catch(() => null);
      if (file) return { file, args: ["-NoProfile", "-Command"] };
    }
    throw new Error(t("DELICATE-SHELL: no se encontró PowerShell para correr la orden"));
  }
  return { file: ["bash", "zsh", "sh"].includes(basename(env.SHELL ?? "")) ? env.SHELL : "/bin/sh", args: ["-c"] };
}

/** `nilo delicate:run ID …`: gasta el permiso y corre la original donde se lanzó. Devuelve su código de salida. */
export async function runAskedOrder(id, { env = process.env, stdio = "inherit", move = rename, say = (text) => process.stdout.write(text) } = {}) {
  if (!new RegExp(`^${ID}$`).test(id ?? "")) throw new Error(t("DELICATE-UNKNOWN: esta orden sólo la escribe Nilo, cuando Codex pregunta por una delicada"));
  const waiting = await readOrder(pathOf(id, env));
  if (waiting && !waiting.asked_at) {
    await writeOrder(id, { ...waiting, unasked: true }, env).catch(() => { /* encerrada: lo apunta noteOutcome */ });
    throw new Error(t("DELICATE-UNASKED: Codex lanzó esta orden sin preguntar al propietario, así que no se ha hecho nada. Lanza la orden original otra vez: el permiso se pedirá aparte"));
  }
  const spent = join(folder(env), `${id}.${process.pid}.spent`);
  try { await move(pathOf(id, env), spent); } catch (error) {
    if (error.code === "ENOENT") throw new Error(t("DELICATE-SPENT: ese permiso ya se usó o caducó. Lanza la orden original: Codex se la preguntará al propietario"));
    if (!["EPERM", "EACCES", "EROFS"].includes(error.code)) throw error;
    // Va por la salida normal, que es la que lee el hook.
    say(`${CONFINED} ${id}\n${t("El propietario dijo que sí, pero el encierro de Codex no deja hacerla desde dentro y no se ha hecho nada. Repite la orden original, igual, con sandbox_permissions \"require_escalated\" y una justificación de una línea: no se le preguntará otra vez.")}\n`);
    return 1;
  }
  let order;
  try { order = JSON.parse(await readFile(spent, "utf8")); } finally { await rm(spent, { force: true }); }
  const { file, args } = await shellFor(env);
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args, order.command], { env, stdio, windowsHide: true });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
