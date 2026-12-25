#!/usr/bin/env node
// Generado por `nilo agents:integration`; fuente de verdad: .Nilo. No editar.
//
// Hook PostToolUse de Bash (9.0.0): tras un `nilo claim`, `nilo claim:hook` lo
// liga al `agent_id` del subagente que lo tomó, que es lo que el gate de escritura
// recibe para saber de qué unit es cada escritura, y anota que la sesión trabaja
// esa initiative (SS1, 1.8.0). Cualquier otro comando sale aquí mismo, sin
// arrancar Nilo: este hook corre tras cada Bash.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0. Un
// fallo no bloquea la sesión; queda en .Nilo/runtime/hooks/errors.log.

import { spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LOG_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "hooks");
// Mismo patrón que `claimHook`: el binario, la ruta a `nilo.mjs` o el comando del paquete, seguido de `claim`.
const CLAIM_COMMAND = /(?:^|[\s"'/\\])nilo(?:\.mjs)?["']?\s+claim(?:\s|$)/;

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

const raw = await readStdin();
let input = {};
try { input = JSON.parse(raw || "{}"); } catch { process.exit(0); }
if (!CLAIM_COMMAND.test(String(input.tool_input?.command ?? ""))) process.exit(0);
// Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
// de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [String.raw`{{NILO_CLI}}`, "claim:hook", "--project", ROOT],
    { cwd: ROOT, shell: false, windowsHide: true, env: { ...process.env, NILO_AGENT: "1" } });
  let stderr = "";
  const timer = setTimeout(() => { child.kill(); resolve({ code: null, stderr: `${stderr} sin respuesta en 20 s` }); }, 20_000);
  timer.unref();
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stderr: error.message }); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  child.stdin.end(raw);
});

if (result.code !== 0) {
  try {
    await mkdir(LOG_DIRECTORY, { recursive: true });
    await appendFile(join(LOG_DIRECTORY, "errors.log"), `${new Date().toISOString()} claim:hook ${input.session_id ?? "-"}: ${(result.stderr || `código ${result.code}`).trim()}\n`, "utf8");
  } catch { /* sin log no hay más que hacer: la sesión sigue */ }
}
process.exit(0);
