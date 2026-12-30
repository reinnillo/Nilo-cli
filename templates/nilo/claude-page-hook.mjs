#!/usr/bin/env node
// Generado por `nilo agents:integration`; fuente de verdad: .Nilo. No editar.
//
// El manual del proyecto llega solo (ME5, 1.8.2): cuando la orden o el fichero de
// esta herramienta lleva la señal de una nota, su página entra en la conversación
// con el resultado. Corre en cada herramienta, así que no arranca la CLI: carga
// src/agents/{{NILO_MODULE}}.mjs del Nilo que lo generó, que es quien lo decide.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0. Nunca
// decide sobre la herramienta; un fallo queda en .Nilo/runtime/hooks/errors.log.

import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

async function logError(error) {
  try {
    await mkdir(LOG_DIRECTORY, { recursive: true });
    await appendFile(join(LOG_DIRECTORY, "errors.log"), `${new Date().toISOString()} memory:page ${error.message}\n`, "utf8");
  } catch { /* sin log no hay más que hacer: la orden sigue */ }
}

try {
  const input = JSON.parse((await readStdin()) || "{}");
  // Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
  // de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
  const ROOT = {{NILO_ROOT}};
  const module = new URL("../src/agents/{{NILO_MODULE}}.mjs", pathToFileURL(String.raw`{{NILO_CLI}}`));
  const { failure, ...response } = await (await import(module.href)).{{NILO_CALL}}({ root: ROOT, input, env: process.env });
  if (failure) await logError(failure);
  if (Object.keys(response).length) process.stdout.write(JSON.stringify(response));
} catch (error) { await logError(error); }
process.exit(0);
