#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Relevo autónomo de la sesión. Claude Code lo lanza en UserPromptSubmit
// (presencia del propietario), SessionStart (arranque de un relevo) y Stop
// (seguir, relevar o dejar parar). La decisión es de `nilo relay:hook`; este
// fichero sólo le pasa la entrada y devuelve su respuesta.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0. Un
// fallo no bloquea la sesión; queda en .Nilo/runtime/relay/hook-errors.log.

import { spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RELAY_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "relay");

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
    await mkdir(RELAY_DIRECTORY, { recursive: true });
    await appendFile(join(RELAY_DIRECTORY, "hook-errors.log"), `${new Date().toISOString()} ${detail.trim()}\n`, "utf8");
  } catch { /* sin log no hay más que hacer: la sesión sigue */ }
}

const raw = await readStdin();
let input = {};
try { input = JSON.parse(raw || "{}"); } catch { process.exit(0); }
const cwd = input.cwd || process.cwd();

// Ruta absoluta al CLI que generó este hook, fijada en el sync.
const result = await new Promise((resolve) => {
  const child = spawn(process.execPath, [String.raw`{{NILO_CLI}}`, "relay:hook", "--project", cwd],
    { cwd, shell: false, windowsHide: true, env: { ...process.env, NILO_AGENT: "1" } });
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
  await logError(`${input.hook_event_name ?? "?"} ${input.session_id ?? "-"}: ${result.stderr || `código ${result.code}`}`);
  process.exit(0);
}
try {
  const response = JSON.parse(result.stdout || "{}");
  if (Object.keys(response).length) process.stdout.write(JSON.stringify(response));
} catch { await logError(`${input.hook_event_name ?? "?"}: respuesta no JSON: ${result.stdout.slice(0, 200)}`); }
process.exit(0);
