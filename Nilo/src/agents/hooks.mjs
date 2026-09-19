import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";

/**
 * Reanclaje del agente por construcción, en vez de por memoria.
 *
 * El orchestrator perdía el hilo en sesiones largas y sobre todo al compactar:
 * el estado del proyecto vivía en su contexto, y el contexto se degrada. Leer
 * más documentación no lo arregla, porque el problema no es que falten reglas
 * sino saber en qué punto del flujo está.
 *
 * Estos hooks hacen que el proveedor recalcule `nilo next` y lo reinyecte al
 * abrir sesión —lo que incluye después de un `/clear`— y en cada turno. Así el
 * agente deja de depender de lo que recuerde.
 *
 * Igual que los perfiles de subagente, esto es opt-in y explícito: ni init ni
 * upgrade lo crean, porque escribe en `.claude`, que es del propietario.
 */

// El marcador tiene que reconocer la ruta tal como quedó escrita, y en Windows
// eso lleva `\`. Compararla con `/` hacía que un segundo sync no reconociera su
// propio hook y acumulara una copia por ejecución.
const MARKER = /[\\/]hooks[\\/]claude-(?:context-hook|write-gate)\.mjs/i;

/**
 * Qué se reancla y qué se vigila.
 *
 * `SessionStart` cubre también el `/clear`, y `PreCompact` mete el estado en el
 * resumen que la compactación va a conservar. `PreToolUse` sobre las
 * herramientas de escritura consulta el write_set en el momento del edit, no
 * después. El matcher de PreCompact acepta "manual"/"auto": sin matcher aplica a
 * los dos, que es lo que se quiere.
 */
const EVENTS = Object.freeze([
  { event: "SessionStart", handler: "context" },
  { event: "UserPromptSubmit", handler: "context" },
  { event: "PreCompact", handler: "context" },
  { event: "PreToolUse", handler: "write", matcher: "Edit|Write|NotebookEdit" },
]);

const HANDLERS = Object.freeze({
  context: { file: "claude-context-hook.mjs", template: "claude-context-hook.mjs" },
  write: { file: "claude-write-gate.mjs", template: "claude-write-gate.mjs" },
});

function cliEntry() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "nilo.mjs");
}

/** Sólo las entradas que Nilo se atribuye; el resto del settings.json es ajeno. */
function isNiloHook(entry) {
  return (entry?.hooks ?? []).some((hook) => typeof hook?.command === "string" && MARKER.test(hook.command));
}

function hookEntry(handlerPath, matcher) {
  const entry = { hooks: [{ type: "command", command: `"${process.execPath}" "${handlerPath}"`, timeout: 15 }] };
  return matcher ? { matcher, ...entry } : entry;
}

export async function syncClaudeHooks({ project = ".", apply = false } = {}) {
  const root = await resolveProject(project);
  const { harness } = harnessPaths(root);
  const directory = join(harness, "hooks");
  const settingsPath = join(root, ".claude", "settings.json");

  const handlers = {};
  for (const [name, definition] of Object.entries(HANDLERS)) {
    const template = await readFile(new URL(`../../templates/nilo/${definition.template}`, import.meta.url), "utf8");
    handlers[name] = { path: join(directory, definition.file), content: template.replaceAll("{{NILO_CLI}}", cliEntry()) };
  }

  const current = (await exists(settingsPath)) ? await readJson(settingsPath) : {};
  const hooks = { ...(current.hooks ?? {}) };
  for (const { event, handler, matcher } of EVENTS) {
    // Se conservan los hooks del propietario y se reemplaza sólo el de Nilo, para
    // que un segundo sync no acumule copias.
    const others = (hooks[event] ?? []).filter((entry) => !isNiloHook(entry));
    hooks[event] = [...others, hookEntry(handlers[handler].path, matcher)];
  }
  const next = { ...current, hooks };

  const result = { status: apply ? "configured" : "preview", provider: "claude",
    events: EVENTS.map(({ event, matcher }) => (matcher ? { event, matcher } : { event })),
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, entry]) => [name, relative(root, entry.path).replaceAll("\\", "/")])),
    settings: relative(root, settingsPath).replaceAll("\\", "/"),
    cli: cliEntry(), policy: "explicit-sync-only",
    // El gate de escritura nunca deniega: ampliar el alcance de una unit es una
    // decisión del propietario, no un efecto secundario del edit.
    write_gate: "ask-never-deny",
    preserved_hooks: Object.fromEntries(EVENTS.map(({ event }) => [event,
      (current.hooks?.[event] ?? []).filter((entry) => !isNiloHook(entry)).length])) };
  if (!apply) return result;

  await mkdir(directory, { recursive: true });
  for (const entry of Object.values(handlers)) await writeFile(entry.path, entry.content, "utf8");
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeJsonAtomic(settingsPath, next);
  return result;
}
