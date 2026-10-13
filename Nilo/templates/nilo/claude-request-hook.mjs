#!/usr/bin/env node
// Generado por `nilo agents:integration`; fuente de verdad: .Nilo. No editar.
//
// Hook PostToolUse de Bash (10.1.0): tras un comando de peticiones que deja un
// despertar pendiente (request:send, complete, reject o cancel), `nilo
// request:hook` despierta a la otra parte con el modo de permisos de esta
// sesión, que sólo llega en la entrada del hook. Cualquier otro comando sale
// aquí mismo, sin arrancar Nilo: este hook corre tras cada Bash.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0. Un
// fallo no bloquea la sesión; queda en .Nilo/runtime/hooks/errors.log.

import { spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LOG_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "hooks");
// El binario, la ruta a `nilo.mjs` o el comando del paquete, seguido de un comando de peticiones que despierta.
const REQUEST_COMMAND = /(?:^|[\s"'/\\])nilo(?:\.mjs)?["']?\s+request:(?:send|complete|reject|cancel)(?:\s|$)/;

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
    await appendFile(join(LOG_DIRECTORY, "errors.log"), `${new Date().toISOString()} request:hook ${detail.trim()}\n`, "utf8");
  } catch { /* sin log no hay más que hacer: la sesión sigue */ }
}

const raw = await readStdin();
let input = {};
try { input = JSON.parse(raw || "{}"); } catch { process.exit(0); }
if (!REQUEST_COMMAND.test(String(input.tool_input?.command ?? ""))) process.exit(0);
// Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
// de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [String.raw`{{NILO_CLI}}`, "request:hook", "--project", ROOT],
    { cwd: ROOT, shell: false, windowsHide: true, env: { ...process.env, NILO_AGENT: "1" } });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => { child.kill(); resolve({ code: null, stdout, stderr: `${stderr} sin respuesta en 110 s` }); }, 110_000);
  timer.unref();
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  child.stdin.end(raw);
});

if (result.code !== 0) {
  await logError(`${input.session_id ?? "-"}: ${(result.stderr || `código ${result.code}`).trim()}`);
  process.exit(0);
}
try {
  const response = JSON.parse(result.stdout || "{}");
  if (Object.keys(response).length) process.stdout.write(JSON.stringify(response));
} catch { await logError(`respuesta no JSON: ${result.stdout.slice(0, 200)}`); }
process.exit(0);
