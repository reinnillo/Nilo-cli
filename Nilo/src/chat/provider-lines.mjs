import { INSPECT_DENY } from "#autonomy/unattended";
import { SECRET_READ_RULES } from "#governance/delicate-actions";

/**
 * Cómo se le habla a cada CLI en un turno de chat y cómo se lee lo que va
 * contando (CH1, 1.7.5). Es lo único que sabe de sus líneas y de sus eventos.
 *
 * - `args`: la línea de un turno. `walled` es que Nilo lo encierra (CH2): dentro
 *   trabaja sin preguntar; sin encierro sólo consulta. La tarea va por stdin.
 * - `read`: lo que un evento dice al propietario, en el vocabulario común:
 *   `session` (la sesión existe), `text` (habla) y `step` (hace algo). Un evento
 *   que no se conoce no dice nada, y el final lo decide el código de salida.
 * - `keeps`: los eventos que hacen falta para saber cómo terminó y cuánto gastó.
 * - `missing` y `taken`: lo que contesta la CLI cuando se le pide seguir una
 *   sesión que no guardó, o crear una que ya existe. Con eso se sabe si una sesión
 *   quedó a medias, sin suponerlo.
 *
 * Contrastado el 2026-12-24 con Claude Code 2.1.355 y 2.1.357, y Codex 0.178.0.
 */

const VERBS = Object.freeze({ Bash: "Ejecuta", PowerShell: "Ejecuta", Read: "Lee", Edit: "Cambia", MultiEdit: "Cambia", Write: "Escribe", NotebookEdit: "Cambia",
  Grep: "Busca", Glob: "Busca", WebSearch: "Busca en internet", WebFetch: "Lee en internet", Task: "Encarga", Agent: "Encarga" });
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
const attached = (prompt, images) => (images.length ? `${prompt}\n\nImágenes que manda el propietario, para que las abras: ${images.join(", ")}` : prompt);

/** Los ficheros con claves de un proyecto. `.env.example` no está: se escribe para leerse. */
const SECRET_FILES = [".env", ".env.local", ".env.*.local", ".env.production", ".env.development", ".env.staging", ".env.test"];

/**
 * Las reglas de Claude en un turno. Encerrado, no se le pregunta nada: el límite es el
 * encierro. Los `.env` se niegan a sus herramientas de lectura, que es una regla y no un
 * muro: los programas del proyecto los leen. Sin encierro, sólo consulta.
 */
export const chatPermissions = (walled) => (walled ? {
  allow: ["Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Skill", "TodoWrite"],
  deny: [...SECRET_FILES.flatMap((name) => [`Read(**/${name})`, `Edit(**/${name})`]), ...SECRET_READ_RULES, "Edit(**/*.pem)"],
} : { deny: [...INSPECT_DENY, ...SECRET_READ_RULES] });

export const CHAT_LINES = Object.freeze({
  claude: Object.freeze({
    args: ({ session, started, settings, walled }) => ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", walled ? "acceptEdits" : "dontAsk",
      "--settings", settings, started ? "--resume" : "--session-id", session],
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
      if (event.type === "item.completed" && item?.type === "file_change") return [{ kind: "step", text: `Cambia ${(item.changes ?? []).map((change) => change.path).join(", ")}`.slice(0, STEP_CHARS) }];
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
