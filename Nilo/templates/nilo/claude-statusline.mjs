#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Statusline de Nilo. Claude Code le pasa por stdin la ventana de contexto real
// del modelo y el uso del último turno; ningún hook recibe esos datos. Se
// guardan por sesión en .Nilo/runtime/context/session-<id>.json, que es de
// donde `nilo next` saca la medida, y se pinta una línea con la unit, el paso y
// el contexto.
//
// La traducción de la entrada replica `statuslineRecord` de
// src/agents/session-context.mjs; la prueba de la statusline las compara.
// Nunca falla: una statusline rota no puede estorbar la sesión.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Este fichero vive en <proyecto>/.Nilo/hooks: la medida es del runtime del
// mismo arnés, no del cwd de la sesión.
const CONTEXT_DIRECTORY = join(dirname(dirname(fileURLToPath(import.meta.url))), "runtime", "context");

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

function safeSessionName(sessionId) {
  const safe = String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return safe && !/^\.+$/.test(safe) ? safe : null;
}

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);

function record(input) {
  const window = positive(input?.context_window?.context_window_size);
  const usage = input?.context_window?.current_usage;
  const tokens = usage && typeof usage === "object"
    ? positive(["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
      .reduce((sum, key) => sum + (Number.isFinite(usage[key]) ? usage[key] : 0), 0))
    : null;
  if (!window || !tokens) return null;
  return { window, tokens, pct: Math.round((tokens / window) * 100), model: input?.model?.id ?? null, at: new Date().toISOString() };
}

const compactTokens = (value) => (value >= 1_000_000 ? `${Math.round(value / 100_000) / 10}M` : `${Math.round(value / 1000)}k`);

let line = "Nilo";
try {
  const input = JSON.parse((await readStdin()) || "{}");
  const safe = safeSessionName(input.session_id);
  const measured = record(input);
  if (safe && measured) {
    await mkdir(CONTEXT_DIRECTORY, { recursive: true });
    const path = join(CONTEXT_DIRECTORY, `session-${safe}.json`);
    // Escritura atómica: el hook puede leer mientras la statusline escribe.
    await writeFile(`${path}.tmp`, JSON.stringify(measured), "utf8");
    await rename(`${path}.tmp`, path);
  }
  // La unit y el paso los deja el hook de contexto en cada turno: la statusline
  // se pinta muy a menudo y no puede recalcular `next`.
  let state = null;
  if (safe) { try { state = JSON.parse(await readFile(join(CONTEXT_DIRECTORY, `hook-${safe}.json`), "utf8")); } catch { state = null; } }
  const parts = ["Nilo"];
  if (state?.unit) parts.push(state.unit);
  if (state?.step) parts.push(String(state.step).slice(0, 60));
  parts.push(measured ? `ctx ${measured.pct}% de ${compactTokens(measured.window)}` : "ctx sin medir");
  line = parts.join(" · ");
} catch { /* la línea mínima basta */ }

process.stdout.write(line);
process.exit(0);
