#!/usr/bin/env node
// Generado por `nilo agents:integration`; fuente de verdad: .Nilo. No editar.
//
// Hook cuya decisión es de un comando de Nilo: `nilo {{NILO_COMMAND}}`. Este
// fichero sólo le pasa la entrada del hook por stdin y devuelve su respuesta.
// La apertura de la sesión (session:hook), la autonomía (autonomy:hook, también en Codex) y las
// métricas de subagentes (metrics:subagent:hook) se generan de esta plantilla.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0. Un
// fallo no bloquea la sesión; queda en .Nilo/runtime/hooks/errors.log.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Un agente de otro proveedor que Nilo invocó lleva su run en el entorno: no es el
// orchestrator, y un hook de orquestación no actúa en él (fijado en el sync).
if ({{NILO_ORCHESTRATION}} && process.env["{{NILO_EXTERNAL_ENV}}"]) process.exit(0);

const LOG_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "hooks");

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

async function logError(detail) {
  try {
    await mkdir(LOG_DIRECTORY, { recursive: true });
    await appendFile(join(LOG_DIRECTORY, "errors.log"), `${new Date().toISOString()} {{NILO_COMMAND}} ${detail.trim()}\n`, "utf8");
  } catch { /* sin log no hay más que hacer: la sesión sigue */ }
}

const raw = await readStdin();
let input = {};
try { input = JSON.parse(raw || "{}"); } catch { process.exit(0); }
// Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
// de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
const ROOT = {{NILO_ROOT}};
const OWN = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
// Un hook que corre en cada herramienta sólo arranca la CLI si el comando le concierne.
const agent = Boolean(input.agent_id || (process.env["{{NILO_EXTERNAL_ENV}}"] && process.env["{{NILO_ROLE_AGENT_ENV}}"]));
const MATCH = agent ? String.raw`{{NILO_MATCH_AGENT}}` : String.raw`{{NILO_MATCH}}`;
const TOUCHED = String(input.tool_input?.command ?? input.tool_input?.file_path ?? "");
// Un parche (Codex) escribe ficheros, diga lo que diga su texto: se mira siempre.
if (MATCH && !TOUCHED.includes("*** Begin Patch") && !new RegExp(MATCH).test(TOUCHED)) process.exit(0);

// Ruta absoluta al CLI que generó este hook, fijada en el sync.
const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [String.raw`{{NILO_CLI}}`, "{{NILO_COMMAND}}", ...{{NILO_ARGS}}, "--project", ROOT],
    { cwd: ROOT, shell: false, windowsHide: true, env: { ...process.env, NILO_AGENT: "1", ...(ROOT === OWN ? {} : { {{NILO_HOOKS_FROM}}: OWN }) } });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => { child.kill(); resolve({ code: null, stdout, stderr: `${stderr} no answer in 110 s` }); }, 110_000);
  timer.unref();
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  child.stdin.end(raw);
});

if (result.code !== 0) {
  await logError(`${input.hook_event_name ?? "?"} ${input.session_id ?? "-"}: ${result.stderr || `exit code ${result.code}`}`);
  process.exit(0);
}
try {
  const response = JSON.parse(result.stdout || "{}");
  if (Object.keys(response).length) process.stdout.write(JSON.stringify(response));
} catch { await logError(`${input.hook_event_name ?? "?"}: answer is not JSON: ${result.stdout.slice(0, 200)}`); }
process.exit(0);
