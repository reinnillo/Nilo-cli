import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { scmFor } from "#core/scm";
import { headId as snapshotHead } from "#core/snapshot";

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * El control de versiones que declara la configuración para la raíz, y si puede
 * medir, con los repos git que hay bajo ella (U2, 16.0.0). Con git sin
 * repositorio el flujo no puede medir ni congelar: se dice la salida.
 */
function versionControlCheck(root) {
  const check = rootVersionControl(root);
  const nested = scmFor(root).repositories().filter((repository) => repository.path !== ".").map((repository) => repository.path);
  return nested.length ? { ...check, detail: `${check.detail}; y ${nested.length} repo(s) git bajo la raíz: ${nested.join(", ")}` } : check;
}

function rootVersionControl(root) {
  const scm = scmFor(root);
  if (scm.name === "none") {
    const head = snapshotHead(root);
    return { id: "git", status: head ? "PASS" : "WARN", detail: head
      ? `sin git (scm.provider none): Nilo mide y congela con instantáneas propias; cabeza ${head.slice(0, 12)}`
      : "sin git (scm.provider none) y sin instantánea base: nilo scm:use --provider none la crea" };
  }
  // Un proyecto dentro de un repositorio que no empieza en él no se mide: el error dice por qué y qué hacer.
  let available;
  try { available = scm.available(); } catch (error) { return { id: "git", status: "WARN", detail: error.message }; }
  return available
    ? { id: "git", status: "PASS", detail: "scm.provider git y la raíz es un repositorio" }
    : { id: "git", status: "WARN", detail: "scm.provider git y la raíz no es un repositorio: el flujo no puede medir ni congelar. "
      + "git init, o nilo scm:use --provider none para medir con instantáneas de Nilo" };
}

export async function doctor(project = ".") {
  const root = resolve(project);
  const checks = [];
  const configPath = join(root, ".Nilo", "config.json");
  const currentPath = join(root, ".Nilo", "CURRENT.json");
  const agentsPath = join(root, "AGENTS.md");
  let config = null;
  if (await exists(configPath)) {
    try {
      config = JSON.parse(await readFile(configPath, "utf8"));
    } catch {
      config = null;
    }
  }
  const docsPath = join(root, config?.paths?.docs ?? "docs");

  checks.push({ id: "node", status: "PASS", detail: process.version });
  checks.push(versionControlCheck(root));
  checks.push({ id: "config", status: (await exists(configPath)) ? "PASS" : "FAIL", detail: configPath });
  checks.push({ id: "current", status: (await exists(currentPath)) ? "PASS" : "FAIL", detail: currentPath });
  // Las vistas humanas son derivadas y pueden no existir en una instalación
  // limpia; su ausencia no es corrupción del estado administrado.
  checks.push({ id: "docs", status: (await exists(docsPath)) ? "PASS" : "WARN", detail: docsPath });
  checks.push({ id: "agents", status: (await exists(agentsPath)) ? "PASS" : "WARN", detail: agentsPath });

  if (await exists(configPath)) {
    try {
      config = config ?? JSON.parse(await readFile(configPath, "utf8"));
      const missing = [];
      for (const path of config.documentation?.required ?? []) {
        if (!(await exists(join(root, path)))) missing.push(path);
      }
      checks.push({
        id: "documentation",
        status: missing.length === 0 ? "PASS" : "WARN",
        detail: missing.length === 0 ? "Todos los documentos requeridos existen" : `Faltan: ${missing.join(", ")}`,
      });
    } catch (error) {
      checks.push({ id: "configuration-json", status: "FAIL", detail: error.message });
    }
  }

  return { root, checks, ok: checks.every((check) => check.status !== "FAIL") };
}
