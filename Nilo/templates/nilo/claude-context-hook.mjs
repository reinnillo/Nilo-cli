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
import { stat } from "node:fs/promises";

// Sin medición real del contexto no se inventa un número: la estimación sale del
// tamaño del transcript y se declara como estimación. Para decidir "releva
// ahora" no hace falta más precisión.
const CHARS_PER_TOKEN = 4;
const DEFAULT_CONTEXT_LIMIT = Number(process.env.NILO_CONTEXT_LIMIT) || 200_000;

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
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? stdout : null));
    setTimeout(() => { child.kill(); resolve(null); }, 10_000).unref();
  });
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
const args = [String.raw`{{NILO_CLI}}`, "next", "--project", cwd, "--renew-claim"];
if (tokens !== null) args.push("--context-tokens", String(tokens), "--context-limit", String(DEFAULT_CONTEXT_LIMIT));

const output = await runNilo(args, cwd);
if (!output) process.exit(0);

// El payload se entrega como datos con una instrucción explícita de precedencia:
// si el contexto del agente contradice esto, manda esto.
const context = [
  "<nilo-estado-autoritativo>",
  "Estado real del proyecto segun Nilo, recalculado ahora. Si tu contexto o el",
  "resumen de una compactacion dicen otra cosa, manda este payload. Ejecuta el",
  "comando de `next` en vez de inferir el siguiente paso de la documentacion.",
  output.trim(),
  "</nilo-estado-autoritativo>",
].join("\n");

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
