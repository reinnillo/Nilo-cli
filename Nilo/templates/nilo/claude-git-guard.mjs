#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Guarda de identidad Git antes de `git commit`, `git push` y `gh`: comprueba
// que lo que va a salir es de la cuenta dueña del repo, según el perfil del
// propietario. Un commit o un push con la cuenta equivocada no se deshace
// quitando el hook después; se evita aquí.
//
// También redirige a `harness:feedback` un issue o un comentario abierto a mano
// con `gh` contra el tracker de Nilo: el feedback sólo va por esos comandos.
//
// Sólo se pronuncia cuando hay una cuenta resuelta y no coincide: entonces
// deniega con el comando que lo arregla. Sin perfil, sin cuentas o si Nilo no
// responde, calla. Contrato: JSON por stdin, JSON por stdout, SIEMPRE exit 0.

import { spawn } from "node:child_process";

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

function runNilo(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: true });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stdin?.end();
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(stdout));
    setTimeout(() => { child.kill(); resolve(null); }, 10_000).unref();
  });
}

const input = JSON.parse((await readStdin()) || "{}");
const cwd = input.cwd || process.cwd();
const command = String(input.tool_input?.command ?? "");

if (!/\bgit\b[^;&|]*\b(?:commit|push)\b|(?:^|[\s;&|(])gh\s/.test(command)) { process.stdout.write(""); process.exit(0); }

const output = await runNilo([String.raw`{{NILO_CLI}}`, "git:identity:guard", "--hook", "claude", "--command", command, "--project", cwd], cwd);
let verdict;
try { verdict = JSON.parse(output); } catch { verdict = null; }
if (!verdict || verdict.ok !== false) { process.stdout.write(""); process.exit(0); }

process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: verdict.message
      ?? `Nilo: ${verdict.reasons.join("; ")}. Arréglalo con \`${verdict.fix}\` (lo aprueba el propietario).` },
}));
process.exit(0);
