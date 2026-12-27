#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// El write_set ya se verificaba al ejecutar y al cerrar, es decir **después** de
// escribir. Aquí se consulta en el momento del edit, que es cuando la respuesta
// todavía evita el trabajo perdido.
//
// El write-set es una reserva, no una jaula (9.0.0): `nilo write:gate` decide con
// el `agent_id` del subagente que escribe. Quien trabaja una unit escribe en su
// reserva y, fuera de toda reserva viva, la extiende; lo reservado por otra unit
// se deniega con su dueño. Sin `agent_id` escribe el orchestrator, fuera de las
// reservas vivas. Nunca pregunta (8.0.0): deniega con el motivo, o calla.
//
// Permitir no es de Nilo (C4, 21.0.0): lo que el gate no deniega sigue la
// evaluación de permisos del host, incluidas las negativas de auto mode. Hasta
// 20.x devolvía `permissionDecision: allow` y con eso autoaprobaba la herramienta.
// La extensión de una reserva se le cuenta al agente como contexto, sin decidir.
//
// En `.Nilo/` decide la tabla de propiedad (I1, 21.1.0): lo que redacta un agente
// (borradores, evidencia, memoria, docs) sigue al host, y lo que sólo cambia la
// CLI (scm, claims, hooks, el perfil del propietario…) se deniega con su comando.
// Una nota que Claude guarda en la memoria del proyecto se comprueba con su contenido (ME1, 1.8.2): por eso el
// gate recibe la entrada entera de la herramienta (`--stdin`).
// La clasificación visual la decide `write:gate` con la unit, igual que al
// planificar: visual:false permite lógica en ui.paths y deniega señales visuales,
// también en las extensiones de la reserva (UI-VISUAL-MISMATCH).
//
// Contrato (verificado contra el esquema de settings.json): JSON por stdin, JSON
// por stdout, SIEMPRE exit 0. Un gate que falla no puede bloquear la sesión.

import { spawn } from "node:child_process";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

function runNilo(args, cwd, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stdin.on("error", () => {}).end(input);
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? stdout : null));
    setTimeout(() => { child.kill(); resolve(null); }, 10_000).unref();
  });
}

const notice = (reason) => JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `Nilo: ${reason}` },
});

const raw = await readStdin();
const input = JSON.parse(raw || "{}");
// Este fichero vive en <proyecto>/.Nilo/hooks: trabaja sobre esa instalación, la
// de la sesión, y no sobre su cwd, que sigue a cada `cd` del agente (P2, 12.2.0).
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;

// Sin ruta que evaluar no hay nada que decidir, y callar dejaría pasar el edit
// igual: es más honesto no pronunciarse.
if (!target) { process.stdout.write(""); process.exit(0); }

// Una ruta relativa es del cwd de la herramienta; al gate le llega relativa a la instalación.
const absolute = isAbsolute(String(target)) ? String(target) : resolve(input.cwd || ROOT, String(target));
const relative = absolute.replaceAll("\\", "/")
  .replace(`${String(ROOT).replaceAll("\\", "/").replace(/\/+$/, "")}/`, "");

// Quien escribe: el subagente que da el host o, en un run de rol (E2, 22.5.0), el de su delegación.
const agentId = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : process.env["{{NILO_ROLE_AGENT_ENV}}"] || null;
const agent = agentId ? ["--agent-id", agentId] : [];
// La sesión dice si escribe como una consulta (SES1, 1.4.0).
const session = typeof input.session_id === "string" && /^[A-Za-z0-9._-]+$/.test(input.session_id) ? ["--session-id", input.session_id] : [];
const output = await runNilo([String.raw`{{NILO_CLI}}`, "write:gate", "--project", ROOT, "--path", relative, "--stdin", ...agent, ...session], ROOT, raw);
if (!output) {
  // Nilo no pudo responder. Callar es lo correcto: un gate roto no debe
  // convertirse en un bloqueo silencioso de todo el trabajo.
  process.stdout.write("");
  process.exit(0);
}

let verdict;
try { verdict = JSON.parse(output); } catch { verdict = null; }
if (!verdict?.decision) { process.stdout.write(""); process.exit(0); }
if (verdict.decision === "allow") { process.stdout.write(verdict.extension ? notice(verdict.reason) : ""); process.exit(0); }

// Nunca se pregunta (8.0.0): lo que no se permite se deniega con el comando que
// lo resuelve, para que el agente siga sin esperar al propietario.
process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Nilo: ${verdict.reason}` },
}));
process.exit(0);
