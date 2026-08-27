import { chmod, cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createFileSafely } from "./files.mjs";
import { readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, resolveProject } from "./paths.mjs";

const MODES = new Set(["standalone", "ecosystem"]);
const FORBIDDEN_BASENAMES = new Set(["/", ".", "..", "home", "alexander", ".claude", "projects"]);

async function filesRecursively(root) {
  const result = [];
  const queue = [root];
  while (queue.length) {
    const directory = queue.shift();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile()) result.push(path);
    }
  }
  return result.sort();
}

function knowledgeRoot(project) { return join(project, ".harness", "knowledge"); }

export async function discoverKnowledge(project = ".") {
  const root = await resolveProject(project);
  let current = root;
  while (true) {
    const configPath = join(current, ".harness", "knowledge", "config.json");
    if (await exists(configPath)) {
      const config = await readJson(configPath);
      if (config.mode === "standalone" && current !== root) break;
      return { project: root, authority: current, root: knowledgeRoot(current), config };
    }
    const locatorPath = join(current, ".harness", "ecosystem.json");
    if (await exists(locatorPath)) {
      const locator = await readJson(locatorPath);
      const authority = isAbsolute(locator.governance_root) ? locator.governance_root : resolve(current, locator.governance_root);
      const authorityReal = await realpath(authority);
      const child = relative(current, authorityReal);
      if (child.startsWith("..") || isAbsolute(child)) throw new Error("governance_root debe permanecer dentro del ecosistema");
      const config = await readJson(join(authorityReal, ".harness", "knowledge", "config.json"));
      if (config.mode !== "ecosystem") throw new Error("locator apunta a una autoridad que no es ecosystem");
      return { project: root, ecosystem: current, authority: authorityReal, root: knowledgeRoot(authorityReal), config, locator };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error("No existe contexto Harness; ejecuta knowledge:init");
}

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
    schema_version: "1.5.0",
    mode,
    id: (ecosystemId ?? name ?? basename(root)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
    ecosystem_root: root,
    authority_root: governance,
    discovery: mode === "ecosystem" ? "descendant-projects" : "project-only",
    memory_policy: "harness-only",
    external_provider_memory: "forbidden",
    catalogs: mode === "ecosystem" ? ["shared/catalog.json", "project/catalog.json"] : ["project/catalog.json"],
  };
  const created = [];
  const candidates = [
    [join(target, "config.json"), `${JSON.stringify(config, null, 2)}\n`],
    [join(target, "project", "catalog.json"), `${JSON.stringify({ schema_version: "1.5.0", scope: "PROJECT", entries: [] }, null, 2)}\n`],
    [join(target, "README.md"), knowledgeReadme(config)],
  ];
  if (mode === "ecosystem") candidates.push([join(target, "shared", "catalog.json"), `${JSON.stringify({ schema_version: "1.5.0", scope: "ECOSYSTEM", entries: [] }, null, 2)}\n`]);
  if (mode === "ecosystem") candidates.push([join(root, ".harness", "ecosystem.json"), `${JSON.stringify({ schema_version: "1.5.0", ecosystem_id: config.id,
    governance_root: relative(root, governance).replaceAll("\\", "/"), discovery: "descendant-projects" }, null, 2)}\n`]);
  for (const [path, content] of candidates) if (await createFileSafely(path, content)) created.push(relative(root, path).replaceAll("\\", "/"));
  return { schema_version: "1.5.0", mode, root, governance_root: governance, knowledge_root: target, created, preserved: candidates.length - created.length };
}

function knowledgeReadme(config) {
  return `# Harness Knowledge Registry\n\nModo: \`${config.mode}\`\nPolítica de memoria: \`harness-only\`\n\nEste directorio es la única memoria persistente autorizada. Los adapters de IA son índices; no son fuentes canónicas.\n\n- \`shared/\`: contratos del ecosistema (sólo modo ecosystem).\n- \`project/\`: conocimiento específico del proyecto.\n- \`imports/\`: fuentes migradas y manifiestos verificables.\n- \`runtime/\`: contexto compilado, descartable.\n`;
}

async function catalogFor(discovery, scope) {
  const area = scope === "ECOSYSTEM" ? "shared" : "project";
  if (scope === "ECOSYSTEM" && discovery.config.mode !== "ecosystem") throw new Error("scope ECOSYSTEM requiere mode ecosystem");
  const base = scope === "PROJECT" && discovery.project !== discovery.authority
    ? join(discovery.project, ".harness", "knowledge")
    : discovery.root;
  const path = join(base, area, "catalog.json");
  if (!(await exists(path))) await writeJsonAtomic(path, { schema_version: "1.5.0", scope, entries: [] });
  return { path, base };
}

export async function importKnowledge({ project = ".", source, label, scope = "ECOSYSTEM", activate = false } = {}) {
  if (!source || !isAbsolute(source)) throw new Error("knowledge:import requiere --source absoluto");
  scope = scope.toUpperCase();
  if (!new Set(["ECOSYSTEM", "PROJECT"]).has(scope)) throw new Error("scope debe ser ECOSYSTEM o PROJECT");
  const discovery = await discoverKnowledge(project);
  const sourceRoot = await realpath(source);
  const sourceStat = await stat(sourceRoot);
  const safeLabel = (label ?? basename(sourceRoot)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (!safeLabel) throw new Error("--label no produce un identificador válido");
  const catalogTarget = await catalogFor(discovery, scope);
  const destination = join(catalogTarget.base, "imports", safeLabel, "raw");
  if (await exists(destination)) throw new Error(`import ya existe: ${safeLabel}`);
  await mkdir(destination, { recursive: true });
  const sourceFiles = sourceStat.isDirectory() ? await filesRecursively(sourceRoot) : [sourceRoot];
  const manifestEntries = [];
  for (const path of sourceFiles) {
    const rel = sourceStat.isDirectory() ? relative(sourceRoot, path) : basename(path);
    const target = join(destination, rel);
    await mkdir(dirname(target), { recursive: true });
    await cp(path, target, { errorOnExist: true, force: false });
    await chmod(target, 0o600);
    const digest = sha256(await readFile(path));
    if (digest !== sha256(await readFile(target))) throw new Error(`copia no íntegra: ${rel}`);
    manifestEntries.push({ source: path, imported: relative(catalogTarget.base, target).replaceAll("\\", "/"), sha256: digest, bytes: (await stat(path)).size });
  }
  const manifest = { schema_version: "1.5.0", label: safeLabel, source_root: sourceRoot, scope, imported_at: new Date().toISOString(), entries: manifestEntries };
  const manifestPath = join(catalogTarget.base, "imports", safeLabel, "manifest.json");
  await writeJsonAtomic(manifestPath, manifest);
  const catalog = await readJson(catalogTarget.path);
  for (const entry of manifestEntries) catalog.entries.push({ id: `${safeLabel}:${relative(destination, join(catalogTarget.base, entry.imported)).replaceAll("\\", "/")}`,
    kind: "IMPORTED-SOURCE", path: entry.imported, sha256: entry.sha256, status: activate ? "ACTIVE" : "REFERENCE", source_manifest: relative(catalogTarget.base, manifestPath).replaceAll("\\", "/") });
  catalog.entries.sort((a, b) => a.id.localeCompare(b.id));
  await writeJsonAtomic(catalogTarget.path, catalog);
  return { ok: true, label: safeLabel, files: manifestEntries.length, manifest: manifestPath, source_sha256: sha256(manifestEntries) };
}

async function effectiveCatalog(discovery) {
  const entries = [];
  for (const rel of discovery.config.catalogs) {
    if (discovery.project !== discovery.authority && rel === "project/catalog.json") continue;
    const path = join(discovery.root, rel);
    if (await exists(path)) entries.push(...(await readJson(path)).entries.map((entry) => ({ ...entry, catalog: rel, base: discovery.root })));
  }
  if (discovery.project !== discovery.authority) {
    const local = join(discovery.project, ".harness", "knowledge", "project", "catalog.json");
    if (await exists(local)) entries.push(...(await readJson(local)).entries.map((entry) => ({ ...entry, catalog: "local:project/catalog.json", base: join(discovery.project, ".harness", "knowledge") })));
  }
  return entries;
}

export async function proposeKnowledge({ project = ".", source, scope = "PROJECT", kind = "LEARNED", title } = {}) {
  if (!source || !isAbsolute(source)) throw new Error("knowledge:propose requiere --source absoluto");
  scope = scope.toUpperCase();
  if (!new Set(["ECOSYSTEM", "PROJECT"]).has(scope)) throw new Error("scope debe ser ECOSYSTEM o PROJECT");
  if (typeof kind !== "string" || !kind.trim()) throw new Error("--kind debe ser texto no vacío");
  if (title !== undefined && (typeof title !== "string" || !title.trim())) throw new Error("--title debe ser texto no vacío");
  const discovery = await discoverKnowledge(project);
  if (scope === "ECOSYSTEM" && discovery.config.mode !== "ecosystem") throw new Error("scope ECOSYSTEM requiere mode ecosystem");
  const sourcePath = await realpath(source);
  if (!(await stat(sourcePath)).isFile()) throw new Error("knowledge:propose requiere un archivo");
  const id = randomUUID();
  const directory = join(discovery.project, ".harness", "runtime", "knowledge-proposals", id);
  const staged = join(directory, "content.md");
  await mkdir(directory, { recursive: true });
  await cp(sourcePath, staged, { errorOnExist: true, force: false });
  await chmod(staged, 0o600);
  const digest = sha256(await readFile(staged));
  const proposal = { schema_version: "1.5.0", id, status: "PROPOSED", scope, kind,
    title: title ?? basename(sourcePath), source: sourcePath, staged, sha256: digest, created_at: new Date().toISOString() };
  const path = join(directory, "proposal.json");
  await writeJsonAtomic(path, proposal);
  return { ...proposal, path };
}

export async function approveKnowledge({ project = ".", proposal, apply = false } = {}) {
  if (!apply) throw new Error("knowledge:approve requiere --apply");
  if (!proposal) throw new Error("knowledge:approve requiere --proposal");
  const discovery = await discoverKnowledge(project);
  const proposalPath = resolve(discovery.project, proposal);
  const proposalsRoot = join(discovery.project, ".harness", "runtime", "knowledge-proposals");
  const child = relative(proposalsRoot, proposalPath);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error("proposal debe estar en runtime/knowledge-proposals");
  const value = await readJson(proposalPath);
  if (value.status !== "PROPOSED") throw new Error(`proposal no está pendiente: ${value.status}`);
  const stagedChild = relative(dirname(proposalPath), resolve(value.staged));
  if (stagedChild.startsWith("..") || isAbsolute(stagedChild)) throw new Error("contenido staged fuera de la propuesta");
  if (sha256(await readFile(value.staged)) !== value.sha256) throw new Error("contenido propuesto cambió");
  const catalogTarget = await catalogFor(discovery, value.scope);
  const slug = value.title.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || value.id;
  const destination = join(catalogTarget.base, "published", value.kind.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"), `${slug}.md`);
  if (!(await createFileSafely(destination, await readFile(value.staged)))) throw new Error(`destino ya existe: ${destination}`);
  const catalog = await readJson(catalogTarget.path);
  const entry = { id: `approved:${value.id}`, kind: value.kind, path: relative(catalogTarget.base, destination).replaceAll("\\", "/"),
    sha256: value.sha256, status: "ACTIVE", source_manifest: relative(catalogTarget.base, proposalPath).replaceAll("\\", "/") };
  catalog.entries.push(entry);
  catalog.entries.sort((a, b) => a.id.localeCompare(b.id));
  await writeJsonAtomic(catalogTarget.path, catalog);
  value.status = "APPROVED";
  value.approved_at = new Date().toISOString();
  value.published = destination;
  await writeJsonAtomic(proposalPath, value);
  return { ok: true, proposal: value.id, published: destination, entry };
}

export async function searchKnowledge({ project = ".", query } = {}) {
  if (!query?.trim()) throw new Error("knowledge:search requiere --query");
  const discovery = await discoverKnowledge(project);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const entry of await effectiveCatalog(discovery)) {
    const path = join(entry.base, entry.path);
    if (!(await exists(path))) continue;
    const text = await readFile(path, "utf8").catch(() => "");
    const haystack = `${entry.id}\n${entry.kind}\n${text}`.toLowerCase();
    const score = words.filter((word) => haystack.includes(word)).length;
    if (score) matches.push({ id: entry.id, kind: entry.kind, status: entry.status, path, score });
  }
  return { query, matches: matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)) };
}

export async function buildKnowledgeContext({ project = "." } = {}) {
  const discovery = await discoverKnowledge(project);
  const entries = await effectiveCatalog(discovery);
  const active = entries.filter((entry) => entry.status === "ACTIVE");
  const references = entries.filter((entry) => entry.status !== "ACTIVE");
  const sections = [];
  for (const entry of active) {
    const path = join(entry.base, entry.path);
    if (await exists(path)) sections.push(`## ${entry.id}\n\nFuente: \`${entry.path}\`\n\n${await readFile(path, "utf8")}`);
  }
  const body = `# Contexto efectivo — ${discovery.config.id}\n\nGenerado por Project Harness. Memoria externa de proveedores: PROHIBIDA.\n\n## Fuentes activas\n\n${active.map((entry) => `- \`${entry.id}\` — ${entry.path}`).join("\n") || "- Ninguna; use knowledge:search sobre fuentes de referencia."}\n\n## Fuentes de referencia buscables\n\n${references.map((entry) => `- \`${entry.id}\` — ${entry.path}`).join("\n") || "- Ninguna"}\n\n${sections.join("\n\n---\n\n")}\n`;
  const output = join(discovery.project, ".harness", "runtime", "context", "CONTEXT.md");
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, body, "utf8");
  await chmod(output, 0o600);
  const lock = { schema_version: "1.5.0", ecosystem: discovery.config.id, authority_root: discovery.authority,
    knowledge_sha256: sha256(entries.map(({ id, sha256: digest, status }) => ({ id, sha256: digest, status }))), entries: entries.length, generated_at: new Date().toISOString() };
  await writeJsonAtomic(join(discovery.project, ".harness", "context.lock.json"), lock);
  return { path: output, lock, active: active.length, references: references.length };
}

export async function syncClaudeAdapter({ project = ".", target, dynamic = false } = {}) {
  const discovery = await discoverKnowledge(project);
  const destination = target ? resolve(target) : join(discovery.project, "CLAUDE.md");
  const content = dynamic
    ? `# Contexto global administrado por Project Harness\n\nEste es el adapter principal de Claude. Aplica a cualquier proyecto; no está ligado a RRHH ni a otro servicio concreto.\n\n- No crees, escribas ni mantengas memoria en \`.claude/memory\` ni en directorios privados del proveedor.\n- Determina primero \`PROJECT_ROOT\`: usa la raíz Git del trabajo actual; si no hay Git, usa la raíz explícita del proyecto, no una subcarpeta accidental.\n- Ejecuta \`project-harness context:build --project "$PROJECT_ROOT"\` antes de trabajar.\n- Lee \`$PROJECT_ROOT/.harness/runtime/context/CONTEXT.md\` y \`$PROJECT_ROOT/.harness/context.lock.json\`.\n- Usa \`project-harness knowledge:search --project "$PROJECT_ROOT" --query "..."\` para recuperar conocimiento.\n- Project Harness descubre automáticamente una autoridad \`ecosystem\` en los ancestros o el registro \`standalone\` local.\n- Si no existe un Harness aplicable, informa la ausencia; no uses memoria privada como fallback.\n- Después aplica los contratos locales del proyecto, su unit activa y su \`.harness/HANDOFF.md\`.\n- El conocimiento nuevo debe entrar al Harness con fuente, scope y aprobación; este adapter no es fuente canónica.\n`
    : `# Contexto administrado por Project Harness\n\nLa única memoria persistente autorizada es \`${discovery.root}\`.\n\n- No crees, escribas ni mantengas memoria en \`.claude/memory\` ni en directorios privados del proveedor.\n- Ejecuta \`project-harness context:build --project "${discovery.project}"\` antes de trabajar.\n- Lee \`${join(discovery.project, ".harness", "runtime", "context", "CONTEXT.md")}\`.\n- Usa \`project-harness knowledge:search --project "${discovery.project}" --query "..."\` para recuperar conocimiento.\n- El conocimiento nuevo debe entrar al Harness con evidencia y revisión; un adapter no es fuente canónica.\n- Respeta el archivo \`.harness/context.lock.json\`, la unit activa y los contratos locales del repositorio.\n`;
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, content, "utf8");
  return { path: destination, sha256: sha256(content), policy: "harness-only", adapter: dynamic ? "global-dynamic" : "project-fixed" };
}

export async function auditProviderMemory({ sources = [] } = {}) {
  const findings = [];
  for (const source of sources) {
    const path = resolve(source);
    if (!(await exists(path))) continue;
    const value = await stat(path);
    const files = value.isDirectory() ? await filesRecursively(path) : [path];
    findings.push({ path, files: files.length, bytes: (await Promise.all(files.map((file) => stat(file)))).reduce((sum, item) => sum + item.size, 0) });
  }
  return { ok: findings.length === 0, policy: "harness-only", findings };
}

export async function knowledgeDoctor({ project = ".", sources = [] } = {}) {
  const errors = [];
  const warnings = [];
  let discovery;
  try { discovery = await discoverKnowledge(project); } catch (error) {
    return { schema_version: "1.5.0", ok: false, errors: [error.message], warnings, entries: 0 };
  }
  const entries = await effectiveCatalog(discovery);
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.id)) errors.push(`id duplicado: ${entry.id}`);
    ids.add(entry.id);
    const path = resolve(entry.base, entry.path);
    const child = relative(entry.base, path);
    if (child.startsWith("..") || isAbsolute(child)) { errors.push(`ruta fuera del knowledge root: ${entry.id}`); continue; }
    if (!(await exists(path))) { errors.push(`fuente ausente: ${entry.id}`); continue; }
    const digest = sha256(await readFile(path));
    if (entry.sha256 && digest !== entry.sha256) errors.push(`hash no coincide: ${entry.id}`);
  }
  const memory = await auditProviderMemory({ sources });
  for (const finding of memory.findings) errors.push(`memoria externa prohibida: ${finding.path} (${finding.files} files)`);
  if (!entries.length) warnings.push("knowledge registry sin fuentes");
  return { schema_version: "1.5.0", ok: errors.length === 0, mode: discovery.config.mode, authority: discovery.authority,
    memory_policy: discovery.config.memory_policy, entries: entries.length, active: entries.filter((entry) => entry.status === "ACTIVE").length, errors, warnings };
}

export async function purgeImportedMemory({ project = ".", source, label, apply = false } = {}) {
  if (!apply) throw new Error("memory:purge requiere --apply");
  if (!source || !isAbsolute(source)) throw new Error("memory:purge requiere --source absoluto");
  const discovery = await discoverKnowledge(project);
  const safeLabel = (label ?? basename(source)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const candidates = [join(discovery.root, "imports", safeLabel, "manifest.json")];
  if (discovery.project !== discovery.authority) candidates.push(join(discovery.project, ".harness", "knowledge", "imports", safeLabel, "manifest.json"));
  const manifestPath = (await Promise.all(candidates.map(async (path) => (await exists(path)) ? path : null))).find(Boolean);
  if (!manifestPath) throw new Error(`manifest de importación ausente: ${safeLabel}`);
  const manifest = await readJson(manifestPath);
  const manifestRoot = resolve(manifestPath, "..", "..", "..");
  const sourceRoot = await realpath(source);
  if (sourceRoot !== manifest.source_root) throw new Error("source no coincide con manifest de importación");
  const normalized = sourceRoot.replaceAll("\\", "/");
  const leaf = basename(normalized).toLowerCase();
  if (normalized === "/" || FORBIDDEN_BASENAMES.has(leaf) || normalized.length < 12) throw new Error(`purga rechazada para ruta amplia: ${sourceRoot}`);
  for (const entry of manifest.entries) {
    if (!(await exists(entry.source))) throw new Error(`source cambió después del import: falta ${entry.source}`);
    if (sha256(await readFile(entry.source)) !== entry.sha256) throw new Error(`source cambió después del import: ${entry.source}`);
    const imported = join(manifestRoot, entry.imported);
    if (sha256(await readFile(imported)) !== entry.sha256) throw new Error(`copia Harness inválida: ${entry.imported}`);
  }
  await rm(sourceRoot, { recursive: true, force: false });
  return { purged: sourceRoot, files: manifest.entries.length, recoverable_from: dirname(manifestPath) };
}
