import { spawn } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { compareReleases } from "#core/release-order";
import { killTree } from "#core/processes";
import { findCodexRollout } from "#agents/codex-rollout";
import { CODEX_RULES, currentCodexRules } from "#agents/codex-rules";

/** Lo que Nilo le pregunta a Codex sobre sí mismo (CD1, 1.8.6), en vez de deducirlo de sus ficheros. */

/** Las pruebas no arrancan el Codex de quien las corre: `off` deja la pregunta sin respuesta. */
export const ASK_CODEX_ENV = "NILO_ASK_CODEX";

const HELLO = Object.freeze([
  { id: 1, method: "initialize", params: { clientInfo: { name: "nilo", title: "Nilo", version: "1" }, capabilities: null } },
  { method: "initialized" },
]);

/**
 * Los hooks que Codex ve en `root`, con su aprobación (`trustStatus`), según `hooks/list` de `codex app-server`: no usa el
 * modelo ni la cuenta. `null` si no contesta a tiempo, no está o no conoce la pregunta. Contrastado con 0.159.0 y 0.180.0.
 */
export async function askCodexHooks(root, { env = process.env, timeoutMs = 10_000 } = {}) {
  if (env[ASK_CODEX_ENV] === "off") return null;
  const windows = process.platform === "win32";
  let child;
  try {
    // En Windows el de npm es un `.cmd`, que sin shell no arranca: la línea es fija.
    child = windows ? spawn("codex app-server", { env, shell: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
      : spawn("codex", ["app-server"], { env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  } catch { return null; }
  const closed = new Promise((resolve) => { child.once("close", resolve); child.once("error", resolve); });
  const answer = new Promise((resolve) => {
    let pending = "";
    child.stdin.on("error", () => resolve(null));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 2 && !message.method) resolve(message.result?.data?.[0]?.hooks ?? null);
      }
    });
    closed.then(() => resolve(null));
    setTimeout(() => resolve(null), timeoutMs).unref();
  });
  child.stdin.write([...HELLO, { id: 2, method: "hooks/list", params: { cwds: [root] } }].map((message) => `${JSON.stringify(message)}\n`).join(""));
  const hooks = await answer;
  // Con la entrada cerrada sale solo; si no, se cierra con lo que haya lanzado.
  child.stdin.end();
  const left = await Promise.race([closed.then(() => true), new Promise((resolve) => { setTimeout(resolve, 1_000, false).unref(); })]);
  if (!left) await killTree(child).catch(() => {});
  return Array.isArray(hooks) ? hooks : null;
}

/** Lo que una conversación de Codex dice de sí en la primera línea de su registro: su id, su versión y de quién es subagente. */
export async function rolloutMeta(path) {
  if (typeof path !== "string" || !path) return null;
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    for await (const line of file.readLines({ encoding: "utf8" })) {
      const entry = JSON.parse(line);
      return entry.type === "session_meta" ? entry.payload ?? null : null;
    }
    return null;
  } catch { return null; } finally { await file.close().catch(() => {}); }
}

/**
 * Lo que sabe hacer cada Codex y desde qué versión consta (CD2, 1.8.6): el único sitio. Con uno anterior, o que no dice su
 * versión, todo sigue como hasta 1.8.5. Contrastado ejecutando 0.159.0, 0.180.0-alpha.5.1 y 0.180.0 contra un modelo falso.
 *
 *   - `rewrite`: su PreToolUse cambia la orden (`permissionDecision: "allow"` con `updatedInput`). Sin cambiarla, `allow` y
 *     `ask` no valen, y con `ask` la orden corre sin preguntar. La orden cambiada se vuelve a mirar contra las reglas.
 *   - `ask`: una regla `prompt` de `.codex/rules/` le pregunta al propietario, y `PermissionRequest` puede contestar por él.
 */
const CODEX_ABILITIES = Object.freeze({ rewrite: "0.159.0", ask: "0.159.0" });
const can = (meta, ability) => Boolean(meta?.cli_version) && compareReleases({ version: meta.cli_version }, { version: CODEX_ABILITIES[ability] }) >= 0;

/** ¿Puede un hook cambiar la orden en la conversación de `input`? */
export const codexRewrites = async (input) => can(await rolloutMeta(input?.transcript_path), "rewrite");

const CHUNK = 256 * 1024;

/** Con qué permisos corre el turno en marcha: el último `turn_context` del registro, leído desde el final. */
export async function currentTurn(path) {
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    let end = (await file.stat()).size;
    let rest = Buffer.alloc(0);
    while (end > 0) {
      const size = Math.min(CHUNK, end);
      const { buffer } = await file.read(Buffer.alloc(size), 0, size, end - size);
      end -= size;
      const text = Buffer.concat([buffer, rest]);
      const cut = end > 0 ? text.indexOf(10) + 1 : 0;
      for (const line of text.subarray(cut).toString("utf8").split("\n").reverse()) {
        if (!line.includes('"turn_context"')) continue;
        try { const entry = JSON.parse(line); if (entry.type === "turn_context") return entry.payload; } catch { /* a medio escribir */ }
      }
      rest = cut ? text.subarray(0, cut) : text;
    }
    return null;
  } catch { return null; } finally { await file.close().catch(() => {}); }
}

/**
 * ¿Le preguntará Codex al propietario por una orden con regla `prompt` en la conversación de `input`? Sólo si su versión sabe,
 * si el turno pregunta y quien contesta es él (no otro modelo), y si la conversación nació con las reglas de Nilo ya puestas:
 * Codex las lee al abrirla, y sin ellas la orden correría sin preguntar. Ante la duda, no.
 */
export async function codexAsks(root, input) {
  if (input?.permission_mode !== "default") return false;
  const meta = await rolloutMeta(input.transcript_path);
  if (!can(meta, "ask")) return false;
  const turn = await currentTurn(input.transcript_path);
  if (!["on-request", "untrusted", "on-failure"].includes(turn?.approval_policy) || (turn.approvals_reviewer ?? "user") !== "user") return false;
  const path = join(root, ...CODEX_RULES.split("/"));
  const [rules, written] = await Promise.all([readFile(path, "utf8").catch(() => null), stat(path).catch(() => null)]);
  return currentCodexRules(rules) && written.mtimeMs < Date.parse(meta.timestamp);
}

/** De qué conversación es `thread`: la suya o, si es un subagente, la que lo abrió, que es la que registran los hooks. */
export async function codexSessionOf(thread, env = process.env) {
  const meta = await rolloutMeta(await findCodexRollout(thread, env));
  return meta?.source?.subagent?.thread_spawn?.parent_thread_id ? meta.session_id ?? meta.source.subagent.thread_spawn.parent_thread_id : thread;
}
