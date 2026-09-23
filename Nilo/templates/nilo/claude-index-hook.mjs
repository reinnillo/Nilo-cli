#!/usr/bin/env node
// Generado por `nilo agents:hooks:sync`; fuente de verdad: .Nilo. No editar.
//
// Refresca en el índice del proyecto sólo el fichero que se acaba de editar,
// para que la búsqueda siguiente lo vea sin esperar al refresco perezoso.
//
// Contrato: entra JSON por stdin, no escribe nada por stdout y SIEMPRE termina
// con código 0. Es un hook posterior a la edición: fallar aquí no puede
// bloquear ni deshacer lo que el agente ya escribió. Tiene presupuesto de
// tiempo; si no le alcanza, el índice lo recoge en la próxima consulta.

import { spawn } from "node:child_process";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUDGET_MS = 3_000;

// Este fichero vive en <proyecto>/.Nilo/hooks: su proyecto es el de dos niveles arriba.
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function readStdin() {
  return new Promise((done) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => done(raw));
    process.stdin.on("error", () => done(""));
    setTimeout(() => done(raw), 1_000).unref();
  });
}

let input = {};
try { input = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); }
const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
if (typeof target !== "string" || !target) process.exit(0);
const absolute = isAbsolute(target) ? target : resolve(input.cwd || ROOT, target);
const path = relative(ROOT, absolute).replaceAll("\\", "/");
if (!path || path.startsWith("..") || isAbsolute(path)) process.exit(0);

// Ruta absoluta al CLI que generó este hook, fijada en el sync: `nilo` en PATH
// es un shim .cmd en Windows y spawn sin shell no lo ejecuta.
const child = spawn(process.execPath, [String.raw`{{NILO_CLI}}`, "index", "--project", ROOT, "--path", path],
  { cwd: ROOT, shell: false, windowsHide: true, stdio: "ignore", env: { ...process.env, NILO_AGENT: "1" } });
child.on("error", () => process.exit(0));
child.on("close", () => process.exit(0));
setTimeout(() => { child.kill(); process.exit(0); }, BUDGET_MS).unref();
