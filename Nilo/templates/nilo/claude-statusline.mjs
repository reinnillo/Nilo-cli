#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Statusline de Nilo. Claude Code le pasa por stdin la ventana de contexto real
// del modelo, el uso, la caché y los límites; ningún hook recibe esos datos.
// Este fichero no traduce ni pinta nada: lee la entrada y la entrega a
// src/agents/statusline.mjs del CLI que lo generó, que es el dueño de la
// traducción y del render. Nunca falla: si el módulo no carga, pinta `Nilo`.

import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Este fichero vive en <proyecto>/.Nilo/hooks: el estado es del mismo arnés,
// no del cwd de la sesión.
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(""));
    setTimeout(() => resolve(raw), 1_000).unref();
  });
}

let line = "Nilo";
try {
  const input = JSON.parse((await readStdin()) || "{}");
  const module = new URL("../src/agents/statusline.mjs", pathToFileURL(String.raw`{{NILO_CLI}}`));
  const { paintStatusline } = await import(module.href);
  line = await paintStatusline({ root: ROOT, input, env: process.env });
} catch { /* la línea mínima basta */ }

process.stdout.write(line);
process.exit(0);
