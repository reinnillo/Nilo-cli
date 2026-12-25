import { INSPECT_DENY } from "#autonomy/unattended";
import { SECRET_RULES } from "#chat/secrets";
import { t, toOwner } from "#core/texts";

/**
 * Cómo se le habla a cada CLI en un turno de chat y cómo se lee lo que va
 * contando (CH1, 1.7.5). Es lo único que sabe de sus líneas y de sus eventos.
 *
 * - `args`: la línea de un turno. `walled` es que Nilo lo encierra (CH2): dentro
 *   trabaja sin preguntar; sin encierro sólo consulta. La tarea va por stdin.
 *   `copies`: sigue una copia de la sesión, y la CLI le da otro código. Sólo si `forks`.
 * - `read`: lo que un evento dice al propietario, en el vocabulario común:
 *   `session` (la sesión existe), `text` (habla) y `step` (hace algo). Un evento
 *   que no se conoce no dice nada, y el final lo decide el código de salida.
 * - `keeps`: los eventos que hacen falta para saber cómo terminó y cuánto gastó.
 * - `missing` y `taken`: lo que contesta la CLI cuando se le pide seguir una
 *   sesión que no guardó, o crear una que ya existe. Con eso se sabe si una sesión
 *   quedó a medias, sin suponerlo.
 *
 * - `live`, si la CLI recibe mensajes mientras trabaja (ML2, 1.8.0): `message` los
 *   escribe con su código, `confirms` dice cuál acaba de leer el agente, `ends` si acabó
 *   con lo que tenía, y `joined` junta en una las cuentas que dio en el mismo proceso.
 *   Claude los lee al acabar la herramienta en marcha, comprobado con 2.1.355 el
 *   2026-12-25: `usage` y `num_turns` son de cada final; `modelUsage` y el coste, de todos.
 *
 * Contrastado el 2026-12-24 con Claude Code 2.1.355 y 2.1.357, y Codex 0.178.0.
 */

const VERBS = toOwner(() => Object.freeze({ Bash: t("Ejecuta"), PowerShell: t("Ejecuta"), Read: t("Lee"), Edit: t("Cambia"), MultiEdit: t("Cambia"), Write: t("Escribe"), NotebookEdit: t("Cambia"),
  Grep: t("Busca"), Glob: t("Busca"), WebSearch: t("Busca en internet"), WebFetch: t("Lee en internet"), Task: t("Encarga"), Agent: t("Encarga") }));
const STEP_CHARS = 400;

/** Lo que hace una herramienta, en una línea: el verbo y sobre qué. */
function describe(tool, input = {}) {
  const about = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.query ?? input.url ?? input.description ?? "";
  return `${VERBS[tool] ?? tool} ${String(about).replace(/\s+/g, " ")}`.trim().slice(0, STEP_CHARS);
}

/** La orden que Codex envuelve en la shell del sistema, sin el envoltorio. */
function unwrap(command) {
  const wrapped = /^(?:"[^"]+"|\S+)\s+(?:-lc|-c|-Command)\s+(['"]?)([\s\S]*)\1$/.exec(String(command));
  return wrapped ? wrapped[2] : String(command);
}

const text = (value) => (typeof value === "string" && value.trim() ? [{ kind: "text", text: value }] : []);
const attached = (prompt, images) => (images.length ? t`${prompt}\n\nImágenes que manda el propietario, para que las abras: ${images.join(", ")}` : prompt);

/**
 * Las reglas de Claude en un turno. Encerrado, no se le pregunta nada: el límite es el
 * encierro. Los ficheros con claves se niegan a sus herramientas de lectura, que es una
 * regla y no un muro: el muro los tapa (EV1, 1.8.0). Sin encierro, sólo consulta.
 */
export const chatPermissions = (walled) => (walled ? {
  allow: ["Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Skill", "TodoWrite"],
  deny: [...SECRET_RULES],
} : { deny: [...INSPECT_DENY, ...SECRET_RULES] });

export const CHAT_LINES = Object.freeze({
  claude: Object.freeze({
    args: ({ session, started, copies, settings, walled }) => ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages", "--permission-mode", walled ? "acceptEdits" : "dontAsk",
      "--settings", settings, started ? "--resume" : "--session-id", session, ...(started && copies ? ["--fork-session"] : [])],
    forks: true,
    input: attached,
    read(event) {
      if (event.type === "system" && event.subtype === "init") return [{ kind: "session", id: event.session_id }];
      // Lo de un subagente es suyo: al propietario le habla la sesión.
      // Un fallo del proveedor llega también como un mensaje con `error`: lo cuenta el final, no el agente.
      if (event.type !== "assistant" || event.parent_tool_use_id || event.error) return [];
      return (event.message?.content ?? []).flatMap((block) => (block.type === "text" ? text(block.text)
        : block.type === "tool_use" ? [{ kind: "step", text: describe(block.name, block.input) }] : []));
    },
    keeps: (event) => event.type === "result",
    live: Object.freeze({
      message: (uuid, prompt) => `${JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text: prompt }] } })}\n`,
      confirms: (event) => (event.type === "user" && event.isReplay ? event.uuid ?? null : null),
      ends: (event) => (event.type === "result" ? { failed: event.is_error === true } : null),
      joined(events) {
        const last = events.at(-1);
        const total = (key) => events.reduce((sum, event) => sum + (event[key] ?? 0), 0);
        return last && events.length > 1 ? { ...last, num_turns: total("num_turns"), duration_ms: total("duration_ms") } : last;
      },
    }),
    missing: /No conversation found with session ID/i,
    taken: /Session ID \S+ is already in use/i,
  }),
  codex: Object.freeze({
    // `exec resume` no admite --sandbox ni --color: el sandbox va por -c.
    args: ({ session, started, images, walled }) => {
      const sandbox = walled ? "danger-full-access" : "read-only";
      const options = [...images.flatMap((path) => ["-i", path]), "--skip-git-repo-check", "--json", "-c", "approval_policy=never", "-c", `sandbox_mode=${sandbox}`];
      return started ? ["exec", "resume", ...options, session, "-"] : ["exec", ...options, "--color", "never", "-"];
    },
    // Las imágenes van en su argumento, y las ve sin abrirlas.
    input: (prompt) => prompt,
    read(event) {
      const { item } = event;
      if (event.type === "thread.started") return [{ kind: "session", id: event.thread_id }];
      if (event.type === "item.completed" && item?.type === "agent_message") return text(item.text);
      if (event.type === "item.started" && item?.type === "command_execution") return [{ kind: "step", text: describe("Bash", { command: unwrap(item.command) }) }];
      if (event.type === "item.completed" && item?.type === "file_change") return [{ kind: "step", text: t`Cambia ${(item.changes ?? []).map((change) => change.path).join(", ")}`.slice(0, STEP_CHARS) }];
      if (event.type === "item.started" && item?.type === "web_search") return [{ kind: "step", text: describe("WebSearch", item) }];
      return [];
    },
    keeps: (event) => ["thread.started", "turn.completed", "turn.failed", "error"].includes(event.type) || event.item?.type === "agent_message",
    missing: /no rollout found for thread id/i,
    taken: null,
  }),
});

export const CHAT_PROVIDERS = Object.freeze(Object.keys(CHAT_LINES));

/** Una línea de la salida como evento, o null si no lo es. */
export function parseLine(line) {
  if (!line.trimStart().startsWith("{")) return null;
  try { const event = JSON.parse(line); return event && typeof event === "object" ? event : null; } catch { return null; }
}
