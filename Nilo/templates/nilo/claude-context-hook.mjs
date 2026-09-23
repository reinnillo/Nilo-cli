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
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Sin medición real del contexto no se inventa un número: la estimación sale del
// tamaño del transcript y se declara como estimación. Para decidir "releva
// ahora" no hace falta más precisión.
const CHARS_PER_TOKEN = 4;
const DEFAULT_CONTEXT_LIMIT = Number(process.env.NILO_CONTEXT_LIMIT) || 200_000;

// Este fichero vive en <proyecto>/.Nilo/hooks: la caché de estado es suya y
// está en el runtime del mismo arnés, no donde diga el cwd de la sesión.
const CACHE_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "context");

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

async function estimatedTokens(transcriptPath) {
  if (!transcriptPath) return null;
  try {
    const { size } = await stat(transcriptPath);
    return Math.round(size / CHARS_PER_TOKEN);
  } catch { return null; }
}

function runNilo(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true,
      env: { ...process.env, NILO_AGENT: "1" } });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? stdout : null));
    setTimeout(() => { child.kill(); resolve(null); }, 10_000).unref();
  });
}

/**
 * Huella del estado sin lo que cambia solo con el reloj: los segundos que le
 * quedan a un claim o a una ventana, y el porcentaje estimado de contexto. Si
 * entrara, el estado "cambiaría" en cada turno y el hook volvería a reinyectar
 * lo mismo. La acción de contexto sí entra: cruzar un umbral es un cambio.
 */
const VOLATILE_KEYS = new Set(["generated_at", "estimated_pct", "expires_in_seconds", "renewed_while_waiting_for_owner"]);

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

/** Un session_id es texto del proveedor: se reduce a un nombre de fichero seguro. */
function cachePath(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return safe && !/^\.+$/.test(safe) ? join(CACHE_DIRECTORY, `hook-${safe}.json`) : null;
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

const input = JSON.parse((await readStdin()) || "{}");
const cwd = input.cwd || process.cwd();
const event = input.hook_event_name || "SessionStart";
const tokens = await estimatedTokens(input.transcript_path);

// Ruta absoluta al CLI que generó este hook. Se fija en el sync porque `nilo`
// en PATH es un shim .cmd en Windows y spawn sin shell no lo ejecuta. Si el CLI
// se reinstala en otro sitio, vuelve a correr `nilo agents:hooks:sync`.
// `--renew-claim` sólo actúa si la unit está esperando una decisión del
// propietario: este hook corre en cada turno suyo, así que es la señal de que
// la sesión sigue viva y la espera es de quien decide, no del agente.
const args = [String.raw`{{NILO_CLI}}`, "next", "--project", cwd, "--renew-claim", "--compact"];
if (tokens !== null) args.push("--context-tokens", String(tokens), "--context-limit", String(DEFAULT_CONTEXT_LIMIT));

const output = await runNilo(args, cwd);
if (!output) process.exit(0);
let payload;
try { payload = JSON.parse(output); } catch { process.exit(0); }
const state = JSON.stringify(payload);
const hash = fingerprint(payload);
const path = input.session_id ? cachePath(input.session_id) : null;

// La precedencia y la política de sesión son texto fijo: van completas al abrir
// sesión (también tras /clear) y al compactar, que es cuando el agente no las
// tiene. En los turnos intermedios sólo viaja lo que cambió.
const full = [
  "<nilo-estado-autoritativo>",
  "Estado real del proyecto segun Nilo, recalculado ahora. Si tu contexto o el",
  "resumen de una compactacion dicen otra cosa, manda este payload. Ejecuta el",
  "comando de `next` en vez de inferir el siguiente paso de la documentacion.",
  "Politica de sesion: entrega el trabajo por HANDOFF antes de compactar; prepara el relevo al 30% del",
  "contexto y releva al 50%. En los turnos siguientes solo recibes el estado cuando cambia.",
  state,
  "</nilo-estado-autoritativo>",
].join("\n");

let context = full;
if (event === "UserPromptSubmit") {
  const cached = await readCache(path);
  if (cached?.hash === hash) {
    const unit = payload.active?.unit_id ?? "-";
    context = `estado Nilo sin cambios · unit ${unit} · paso: ${payload.next?.do ?? "-"}`;
  } else if (cached) {
    context = `<nilo-estado-autoritativo cambio="si">\n${state}\n</nilo-estado-autoritativo>`;
  }
}
// Sin caché escrita, el turno siguiente no podría decir "sin cambios" con
// fundamento: se entrega completo, nunca menos.
if (!(await writeCache(path, { hash, event, at: new Date().toISOString() }))) context = full;

// En PreCompact el payload va al resumen, que es justo lo que el agente
// conservará: sin esto, la compactación se lleva el estado por delante. El aviso
// al propietario dice que se llegó a un punto que la política pedía evitar.
const response = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
if (event === "PreCompact") {
  response.systemMessage = "Nilo: compactando. La política del proyecto es relevar por HANDOFF antes de llegar aquí; "
    + "el estado autoritativo se reinyecta, pero la sesión ya perdió precisión.";
}

process.stdout.write(JSON.stringify(response));
process.exit(0);
