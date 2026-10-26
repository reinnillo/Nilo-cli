import { chmod, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createFileSafely } from "#core/files";
import { readJson } from "#core/json";
import { exists, resolveProject } from "#core/paths";

/**
 * Dónde está la configuración de un proyecto Nilo y de su ecosistema: el
 * localizador (`.Nilo/knowledge/config.json` y, en un servicio de un ecosistema,
 * `.Nilo/ecosystem.json`). Hasta 13.0.0 este módulo era además un catálogo de
 * conocimiento —importar, proponer, aprobar, buscar, hechos y contexto
 * compilado— paralelo a la memoria nativa del proveedor, y ningún paso del
 * flujo lo llamaba.
 */

const MODES = new Set(["standalone", "ecosystem"]);

function knowledgeRoot(project) { return join(project, ".Nilo", "knowledge"); }

export async function discoverKnowledge(project = ".") {
  const root = await resolveProject(project);
  let current = root;
  while (true) {
    const configPath = join(current, ".Nilo", "knowledge", "config.json");
    if (await exists(configPath)) {
      const stored = await readJson(configPath);
      const config = { ...stored,
        ecosystem_root: isAbsolute(stored.ecosystem_root) ? stored.ecosystem_root : resolve(current, stored.ecosystem_root),
        authority_root: isAbsolute(stored.authority_root) ? stored.authority_root : resolve(current, stored.authority_root) };
      if (config.mode === "standalone" && current !== root) break;
      return { project: root, authority: current, root: knowledgeRoot(current), config };
    }
    const locatorPath = join(current, ".Nilo", "ecosystem.json");
    if (await exists(locatorPath)) {
      const locator = await readJson(locatorPath);
      const authority = isAbsolute(locator.governance_root) ? locator.governance_root : resolve(current, locator.governance_root);
      const authorityReal = await realpath(authority);
      const child = relative(current, authorityReal);
      if (child.startsWith("..") || isAbsolute(child)) throw new Error("governance_root debe permanecer dentro del ecosistema");
      const stored = await readJson(join(authorityReal, ".Nilo", "knowledge", "config.json"));
      const config = { ...stored,
        ecosystem_root: isAbsolute(stored.ecosystem_root) ? stored.ecosystem_root : resolve(authorityReal, stored.ecosystem_root),
        authority_root: isAbsolute(stored.authority_root) ? stored.authority_root : resolve(authorityReal, stored.authority_root) };
      if (config.mode !== "ecosystem") throw new Error("locator apunta a una autoridad que no es ecosystem");
      return { project: root, ecosystem: current, authority: authorityReal, root: knowledgeRoot(authorityReal), config, locator };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error("No existe contexto Harness; ejecuta knowledge:init");
}

/** `nilo knowledge:init`: escribe el localizador del proyecto o del ecosistema, sin pisar uno que ya exista. */
export async function initializeKnowledge({ project = ".", mode = "standalone", name, ecosystemId, governanceRoot = "_governance" } = {}) {
  if (!MODES.has(mode)) throw new Error("knowledge:init --mode debe ser standalone o ecosystem");
  const root = await resolveProject(project);
  const governance = mode === "ecosystem" ? resolve(root, governanceRoot) : root;
  if (mode === "ecosystem") {
    const child = relative(root, governance);
    if (!child || child.startsWith("..") || isAbsolute(child)) throw new Error("--governance-root debe ser una subcarpeta del ecosistema");
    await mkdir(governance, { recursive: true });
  }
  const target = knowledgeRoot(governance);
  await mkdir(target, { recursive: true });
  await chmod(target, 0o700);
  const config = {
    schema_version: "3.0.0",
    mode,
    id: (ecosystemId ?? name ?? basename(root)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
    ecosystem_root: relative(governance, root).replaceAll("\\", "/") || ".",
    authority_root: ".",
    discovery: mode === "ecosystem" ? "descendant-projects" : "project-only",
  };
  const created = [];
  const candidates = [[join(target, "config.json"), `${JSON.stringify(config, null, 2)}\n`]];
  if (mode === "ecosystem") candidates.push([join(root, ".Nilo", "ecosystem.json"), `${JSON.stringify({ schema_version: "2.0.0", ecosystem_id: config.id,
    governance_root: relative(root, governance).replaceAll("\\", "/"), discovery: "descendant-projects" }, null, 2)}\n`]);
  for (const [path, content] of candidates) if (await createFileSafely(path, content)) created.push(relative(root, path).replaceAll("\\", "/"));
  return { schema_version: "3.0.0", mode, root, governance_root: governance, knowledge_root: target,
    created, preserved: candidates.length - created.length };
}
