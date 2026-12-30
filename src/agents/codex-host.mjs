import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { killTree } from "#core/processes";
import { findCodexRollout } from "#agents/codex-rollout";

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

/** De qué conversación es `thread`: la suya o, si es un subagente, la que lo abrió, que es la que registran los hooks. */
export async function codexSessionOf(thread, env = process.env) {
  const meta = await rolloutMeta(await findCodexRollout(thread, env));
  return meta?.source?.subagent?.thread_spawn?.parent_thread_id ? meta.session_id ?? meta.source.subagent.thread_spawn.parent_thread_id : thread;
}
