#!/usr/bin/env node
// Generado por `nilo agents:integration`; fuente de verdad: .Nilo. No editar.
//
// El límite de contexto que se cumple (C1, 12.0.0): antes de cada herramienta
// de la sesión principal, si su contexto real llegó al 30 %, la herramienta se
// deniega y la sesión termina el turno, que es cuando Nilo la releva. Un
// subagente (`agent_id`) tiene su propia ventana: termina lo suyo y devuelve.
//
// Corre en cada herramienta: carga sólo la medida de Nilo, no la CLI. Falla
// abierto: sin medida, o ante cualquier error, la herramienta sigue.
//
// Contrato del hook: JSON por stdin, JSON por stdout y SIEMPRE código 0.

import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

try {
  const input = JSON.parse((await readStdin()) || "{}");
  if (!input.agent_id) {
    // Este fichero vive en <proyecto>/.Nilo/hooks: la medida es la de ese proyecto.
    const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    // Ruta absoluta al módulo del CLI que generó este hook, fijada en el sync.
    const { contextGate, toolDenial } = await import(pathToFileURL(String.raw`{{NILO_GATE}}`).href);
    const { over, verdict } = await contextGate({ root, input });
    if (over) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
        permissionDecision: "deny", permissionDecisionReason: toolDenial(verdict) } }));
    }
  }
} catch { /* falla abierto: el límite sólo se cumple con una medida real */ }
process.exit(0);
