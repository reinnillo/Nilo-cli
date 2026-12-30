#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Reancla al agente en el estado real del proyecto en cada turno y al abrir
// sesión. Sin esto, el estado sólo vivía en el contexto del modelo, que se
// degrada al crecer la sesión y se pierde al compactar: el agente no olvidaba
// las reglas, olvidaba en qué punto del flujo estaba.
//
// Contrato del hook (verificado contra los plugins oficiales): entra JSON por
// stdin, sale JSON por stdout y SIEMPRE se termina con código 0. Un hook que
// falla no puede bloquear la sesión del propietario.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Un agente de otro proveedor que Nilo invocó lleva su run en el entorno: no es el
// orchestrator, y el reanclaje en `next` no es para él (fijado en el sync).
if ({{NILO_ORCHESTRATION}} && process.env["{{NILO_EXTERNAL_ENV}}"]) process.exit(0);

// Este fichero vive en <proyecto>/.Nilo/hooks: la caché de estado es suya y
// está en el runtime del mismo arnés, no donde diga el cwd de la sesión.
const CACHE_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "context");
const CLI = String.raw`{{NILO_CLI}}`;
const { safeSessionName } = await import(pathToFileURL(join(dirname(dirname(CLI)), "src", "core", "session-key.mjs")).href);
// Qué del estado toca a esta sesión (RD4, 1.6.0): la regla es de Nilo, la misma con la que resume la salida compacta.
const { sessionView } = await import(pathToFileURL(join(dirname(dirname(CLI)), "src", "work", "next-relevance.mjs")).href);

function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(""));
    setTimeout(() => resolve(raw), 2_000).unref();
  });
}

// Lo que se espera a `next`; la fuente es NEXT_TIME_BUDGET_MS de Nilo, fijada en el sync.
const NEXT_TIME_BUDGET_MS = Number("{{NEXT_TIME_BUDGET_MS}}");

// Lo que se espera a anotar un arranque: cabe en el margen que el hook tiene sobre `next`.
const LAUNCH_TIME_BUDGET_MS = 4_000;

/** La primera línea con algo de un texto, acotada. */
const firstLine = (text) => String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";

/**
 * `next` con su causa si no responde (S2, 9.0.0): un fallo o un plazo vencido
 * se dicen, porque callar dejaba al agente trabajando con el estado viejo sin
 * saberlo.
 */
function runNilo(args, cwd, { input = null, budget = NEXT_TIME_BUDGET_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true,
      env: { ...process.env, NILO_AGENT: "1" } });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ cause: { command: args[1], seconds: budget / 1000 } });
    }, budget);
    timer.unref();
    child.on("error", (error) => { clearTimeout(timer); resolve({ cause: { command: args[1], launch: error.message } }); });
    if (input !== null) child.stdin.on("error", () => {}).end(input);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { stdout } : { cause: { command: args[1], code, detail: firstLine(stderr) } });
    });
  });
}

/**
 * Huella del estado sin lo que cambia solo con el reloj: los segundos que le
 * quedan a un claim o a una ventana, y el porcentaje estimado de contexto. Si
 * entrara, el estado "cambiaría" en cada turno y el hook volvería a reinyectar
 * lo mismo. La acción de contexto sí entra: cruzar un umbral es un cambio. Que
 * `next` reutilizara su decisión anterior (`reused`, RD3 1.6.0) tampoco es un
 * cambio del estado.
 */
const VOLATILE_KEYS = new Set(["generated_at", "used_pct", "used_tokens", "expires_in_seconds", "renewed_while_waiting_for_owner", "reused"]);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === "string") return value.replace(/\b\d+s\b/g, "Ns");
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().filter((key) => !VOLATILE_KEYS.has(key))
    .map((key) => [key, stable(value[key])]));
}

function fingerprint(payload) {
  return createHash("sha256").update(JSON.stringify(stable(payload))).digest("hex");
}

/**
 * Una huella por sección de primer nivel (NX1, 1.5.0). Con una sola huella del
 * payload entero, cualquier cambio (un claim ajeno, una espera) reenviaba el
 * estado completo; con una por sección, el turno lleva sólo las que cambiaron.
 */
function sectionPrints(payload) {
  return Object.fromEntries(Object.keys(payload).filter((key) => !VOLATILE_KEYS.has(key)).map((key) => [key, fingerprint(payload[key] ?? null)]));
}

/** Un session_id es texto del proveedor: se reduce a un nombre de fichero seguro. */
function cachePath(sessionId) {
  const safe = safeSessionName(sessionId);
  return safe ? join(CACHE_DIRECTORY, `hook-${safe}.json`) : null;
}

async function readCache(path) {
  if (!path) return null;
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function writeCache(path, entry) {
  if (!path) return false;
  try {
    await mkdir(CACHE_DIRECTORY, { recursive: true });
    await writeFile(path, JSON.stringify(entry), "utf8");
    return true;
  } catch { return false; }
}

const raw = await readStdin();
const input = JSON.parse(raw || "{}");

// Antes de compactar no se manda el estado (HK1, 1.8.6): vuelve entero al reabrir la conversación. Claude Code lee la salida
// simple de este evento como instrucciones del resumen, y sólo eso (`additionalContext` no lo mira): se le pide lo que Nilo no tiene.
if (input.hook_event_name === "PreCompact") {
  process.stdout.write("Keep in the summary what Nilo does not know: what the owner decided and was not recorded, and what was already tried and did not work. Leave out the state of the project: Nilo gives it back afterwards.\n");
  process.exit(0);
}
// En Codex el encargo de un subagente llega como un mensaje: no es del propietario, y el estado es de quien coordina.
if (input.hook_event_name === "UserPromptSubmit" && input.agent_id) process.exit(0);
// Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
// de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
const ROOT = {{NILO_ROOT}};
const event = input.hook_event_name || "SessionStart";
// Eventos que sólo reciben lo que cambió: cada turno y cada subagente que devuelve (S2, 9.0.0).
const DELTA_EVENTS = new Set(["UserPromptSubmit", "PostToolUse"]);

// Ruta absoluta al CLI que generó este hook. Se fija en el sync porque `nilo`
// en PATH es un shim .cmd en Windows y spawn sin shell no lo ejecuta. Si el CLI
// se reinstala en otro sitio, vuelve a correr `nilo agents:hooks:sync`.
// La medida del contexto la hace Nilo con los datos reales de esta sesión: la
// statusline guarda la ventana y el uso por session_id, y el transcript da el
// último turno si la statusline no escribió.
const args = [CLI, "next", "--project", ROOT, "--compact"];
if (input.session_id) args.push("--session-id", String(input.session_id));
if (input.transcript_path) args.push("--transcript", String(input.transcript_path));

// Un subagente recién lanzado con una delegación (VF3, 1.7.0): su arranque consta antes de calcular
// `next`, que si no pediría resolver una delegación que ya corre. Cualquier otro agente no arranca nada.
// Si no se pudo registrar, el paso de `next` lo dice y el comando de siempre sigue valiendo.
if (event === "PostToolUse" && /--delegation-id\s+\S/.test(String(input.tool_input?.prompt ?? ""))) {
  await runNilo([CLI, "delegation:hook", "--project", ROOT], ROOT, { input: raw, budget: LAUNCH_TIME_BUDGET_MS });
}

// Al abrir, la sesión la registra otro hook que el programa corre a la vez (HK1, 1.8.6): calcular el paso antes de que conste
// daba el de una sesión sin identificar, y el siguiente mensaje lo mandaba todo otra vez. Si no llega, se calcula igual.
if (event === "SessionStart" && /^[A-Za-z0-9._-]+$/.test(String(input.session_id ?? ""))) {
  const session = join(ROOT, ".Nilo", "runtime", "agents", "sessions", `${input.session_id}.json`);
  for (const until = Date.now() + Number(process.env.NILO_SESSION_WAIT_MS ?? "{{SESSION_WAIT_MS}}"); !existsSync(session) && Date.now() < until;) await pause(50);
}

const result = await runNilo(args, ROOT);
const path = input.session_id ? cachePath(input.session_id) : null;
let payload = null;
let cause = result.cause ?? null;
if (!cause) {
  try { payload = JSON.parse(result.stdout); } catch { cause = { output: firstLine(result.stdout) }; }
}
if (!payload) {
  // Sin estado no hay con qué callar: la caché se anula para que el
  // siguiente turno que lo consiga lo entregue completo.
  const { stateUnavailable } = await import(pathToFileURL(join(dirname(dirname(CLI)), "src", "work", "state-notice.mjs")).href);
  const said = stateUnavailable(cause);
  await writeCache(path, { hash: null, event, at: new Date().toISOString(), error: said.agent });
  process.stdout.write(JSON.stringify({ systemMessage: said.owner,
    hookSpecificOutput: { hookEventName: event, additionalContext: [
      "<nilo-state-unavailable>",
      `Nilo could not recompute the state of the project: ${said.agent}.`,
      "What you remember of the state may be out of date. Do not infer the step: run `nilo next --session-id ID` with your session's id and, if it fails",
      "again, report it with `nilo harness:feedback --kind bug` and this cause.",
      "</nilo-state-unavailable>",
    ].join("\n") } }));
  process.exit(0);
}
const state = JSON.stringify(payload);
const hash = fingerprint(payload);
// En los turnos intermedios sólo cuenta lo que toca a la sesión: su unit, su paso, su initiative o
// su frente, lo que pide su acción y lo que decide el propietario. Lo demás no interrumpe (RD4, 1.6.0).
const view = sessionView(payload);
const viewPrints = sectionPrints(view);

// La precedencia y la política de sesión son texto fijo: van completas al abrir
// sesión (también tras /clear y al compactar), que es cuando el agente no las
// tiene. En los turnos intermedios sólo viaja lo que cambió.
const full = [
  "<nilo-state>",
  "The real state of the project according to Nilo, recomputed now. If your context or the summary of a compaction",
  "says otherwise, this payload prevails. Run the command in `next` instead of inferring the next step from the docs.",
  "Session policy: `session` measures your real context; after compacting, this state comes back with `next`.",
  "In the following turns you only receive what changes and concerns your work, and only the sections that changed:",
  "those in `same` are still as you have them and those in `gone` no longer exist. Other initiatives: `nilo next`.",
  state,
  "</nilo-state>",
].join("\n");

// Una sesión que no trabaja la cola (SES1, 1.4.0) recibe el resumen del proyecto, no un paso que ejecutar.
const purpose = payload.session_purpose?.state ?? null;
const summary = [
  "<nilo-summary>",
  "Summary of the project according to Nilo, recomputed now. This session does not work the queue: it is not an order or a step.",
  state,
  "</nilo-summary>",
].join("\n");

let context = purpose ? summary : full;
if (DELTA_EVENTS.has(event)) {
  const cached = await readCache(path);
  if (cached?.view && typeof cached.view === "object") {
    // Sólo las secciones de la sesión que cambiaron, enteras, y los nombres de las que siguen igual o ya no están.
    const changed = Object.keys(viewPrints).filter((key) => cached.view[key] !== viewPrints[key]);
    const same = Object.keys(viewPrints).filter((key) => cached.view[key] === viewPrints[key]);
    const gone = Object.keys(cached.view).filter((key) => !(key in viewPrints));
    const attributes = `changed="yes" same="${same.join(",")}"${gone.length ? ` gone="${gone.join(",")}"` : ""}`;
    const delta = JSON.stringify(Object.fromEntries(changed.map((key) => [key, view[key]])));
    // Nada de lo suyo cambió: el mensaje no lleva nada.
    context = !changed.length && !gone.length ? null : purpose ? `<nilo-summary ${attributes}>\n${delta}\n</nilo-summary>` : `<nilo-state ${attributes}>\n${delta}\n</nilo-state>`;
  } else if (cached) {
    context = purpose ? `<nilo-summary changed="yes">\n${state}\n</nilo-summary>` : `<nilo-state changed="yes">\n${state}\n</nilo-state>`;
  }
}
// Sin caché escrita, el turno siguiente no podría callar con fundamento: se
// entrega completo, nunca menos.
// La unit, su posición en el árbol, el tamaño de su initiative, con quién está y
// el paso van también a la caché: la statusline los pinta sin recalcular `next`.
if (!(await writeCache(path, { hash, view: viewPrints, event, at: new Date().toISOString(),
  unit: payload.active?.unit_id ?? null, step: payload.next?.do ?? null,
  placement: payload.active?.placement ?? null, initiative_size: payload.active?.initiative_size ?? null,
  actor_role: payload.active?.actor_role ?? null, purpose }))) context = purpose ? summary : full;

const response = context === null ? {} : { hookSpecificOutput: { hookEventName: event, additionalContext: context } };

process.stdout.write(JSON.stringify(response));
process.exit(0);
