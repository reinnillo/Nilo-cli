import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function gitAvailable(root) {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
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
  checks.push({ id: "git", status: gitAvailable(root) ? "PASS" : "WARN", detail: "Git es opcional para bootstrap y obligatorio para gobierno" });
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
