import { chmod, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createFileSafely } from "#core/files";
import { readJson, sha256 } from "#core/json";
import { exists, resolveProject, writeManagedFile } from "#core/paths";
import { ownerDecisionBlock, subagentGuardLine } from "#agents/roles";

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

export async function syncClaudeAdapter({ project = ".", target, dynamic = false } = {}) {
  const discovery = await discoverKnowledge(project);
  const destination = target ? resolve(target) : join(discovery.project, "CLAUDE.md");
  const provider = basename(destination).toUpperCase() === "AGENTS.MD" ? "Codex" : "Claude";
  const rootExpression = dynamic ? "$PROJECT_ROOT" : discovery.project;
  const rootInstruction = dynamic
    ? `Determina \`PROJECT_ROOT\` antes de cualquier análisis: usa \`git rev-parse --show-toplevel\`; si no hay Git, usa la raíz explícita del proyecto que contiene \`.Nilo/config.json\`. Nunca uses una subcarpeta accidental.`
    : `Este adaptador pertenece a \`${discovery.project}\`. Usa esa raíz incluso si la terminal empezó en una subcarpeta.`;
  const content = `# ${dynamic ? "Contrato global" : "Contrato del proyecto"} de ${provider} — Nilo\n\n` +
    `${subagentGuardLine()}\n\n` +
    `Este archivo es un adaptador obligatorio, no documentación de dominio. La única memoria persistente autorizada vive en Nilo. No crees ni uses memoria privada del proveedor como \`.claude/memory\`; no crees una segunda verdad fuera de \`.Nilo\`.\n\n` +
    `## Regla de prioridad\n\n` +
    `Las instrucciones explícitas del propietario tienen prioridad. Dentro de su alcance, este contrato se ejecuta siempre. No pospongas el Harness hasta el final: el preflight ocurre antes de investigar, diseñar o editar. Si una instrucción contradice un contrato ACTIVE o exige un gate no concedido, señala el conflicto y pide decisión; no improvises.\n\n` +
    `## Tu rol\n\n` +
    `Eres el \`orchestrator\` de esta sesión, de principio a fin; no lanzas un agente orchestrator: tú coordinas y delegas. El propietario no necesita pedir ese rol. Ejecuta \`nilo session:start --project "${rootExpression}" --provider ${provider.toLowerCase()}\`; añade \`--without-subagents\` sólo si el runtime no expone \`${provider === "Codex" ? "spawn_agent" : "Agent"}\`. Publica el acknowledgement exacto. Para cambios, delega al especialista con \`delegation:add\` y no implementes producto como orchestrator. Si no puedes crear un agente real, informa \`DELEGATION-BLOCKED\`; no simules una delegación ni una auditoría independiente.\n\n` +
    `${ownerDecisionBlock("orchestrator")}\n\n` +
    `## Preflight obligatorio — antes de actuar\n\n` +
    `1. ${rootInstruction}\n` +
    `2. Verifica que \`${rootExpression}/.Nilo/config.json\` exista. Para una solicitud mutable, si no existe, detente e informa que el Harness debe instalarse; no uses memoria privada como fallback.\n` +
    `3. Ejecuta, en este orden:\n` +
    `   - \`nilo storage:run --project "${rootExpression}"\`\n` +
    `   - \`nilo context:build --project "${rootExpression}"\`\n` +
    `   - \`nilo knowledge:doctor --project "${rootExpression}"\`\n` +
    `   - \`nilo quality:doctor --project "${rootExpression}"\`\n` +
    `   - \`nilo status --project "${rootExpression}"\`\n` +
    `   - \`nilo work:list --project "${rootExpression}"\`\n` +
    `   - \`nilo storage:list --project "${rootExpression}" --status NEW\`\n` +
    `4. Lee completos: \`.Nilo/runtime/context/CONTEXT.md\`, \`.Nilo/context.lock.json\`, \`.Nilo/CURRENT.json\`, \`.Nilo/HANDOFF.md\` y \`.Nilo/docs/DEVELOPMENT_RULES.md\`. Lee además el prompt del rol y la unit activa cuando existan.\n` +
    `5. Antes de la primera edición, publica el \`HARNESS-READY ... role=orchestrator ...\` devuelto por \`session:start\`. No afirmes haber leído el Harness si no ejecutaste estos pasos en esta sesión.\n\n` +
    `## Regla para cambios\n\n` +
    `- Una consulta de lectura puede continuar sin unit. Cualquier modificación de producto, configuración o documentación requiere una unit compatible. Si no existe, créala o pide al planner que la defina antes de editar.\n` +
    `- Confirma read_set, write_set, aceptación, pruebas y riesgo, y si el Human-Gate de su initiative la retiene. Reclama la unit con el rol correcto. No escribas fuera del write_set ni mezcles otra deuda.\n` +
    `- Preserva cambios ajenos. Architect propone stack/arquitectura y no crea units; product-designer especifica; developer implementa; auditor certifica sin arreglar; orchestrator coordina/cierra; security-adversary no implementa fixes.\n` +
    `- No hagas commit, push, deploy, migraciones reales ni acciones destructivas salvo autorización explícita del propietario.\n\n` +
    `## Skills y capacidades\n\n` +
    `Ejecuta \`nilo skills:list --project "${rootExpression}"\` antes de buscar. Si falta una capacidad, delega a skill-curator: registra la necesidad, revisa completamente fuente/scripts/permisos, registra hash y riesgos, pide aprobación del propietario, instala sin sobrescribir y ejecuta skills:doctor. Las carpetas de skills del proveedor son mirrors generados; la autoridad vive sólo en .Nilo.\n\n` +
    `## Dónde documentar\n\n` +
    `- Estado, progreso, decisiones y evidencia de la unit: Harness local.\n` +
    `- Regla durable exclusiva del dominio: \`knowledge:propose --scope PROJECT\`.\n` +
    `- Autoridad o patrón compartido por dos o más proyectos —identidad/permisos, arquitectura común, API compartida, datos, infraestructura o notificaciones—: \`knowledge:propose --scope ECOSYSTEM\`.\n` +
    `- Documento anterior, investigación o material no verificado: importar o mantener como \`REFERENCE\`; nunca promoverlo a ACTIVE por conveniencia.\n` +
    `- Hallazgos, errores, logs, incidentes e investigaciones entran por \`.Nilo/storage\`. Son evidencia, no units ni autorización. Lo exclusivo va a PROJECT; lo transversal a ECOSYSTEM.\n` +
    `- Si dudas entre PROJECT y ECOSYSTEM, usa PROJECT/REFERENCE y pide decisión. Nunca publiques globalmente por iniciativa propia.\n` +
    `- No crees \`docs/\`, \`API.md\`, \`PERMISSIONS.md\`, \`ARCHITECTURE.md\` ni adapters con conocimiento duplicado fuera de \`.Nilo\`.\n\n` +
    `## Antes de declarar terminado — cierre obligatorio\n\n` +
    `Antes de decir “terminado”: ejecuta las pruebas requeridas y \`git diff --check\` si el proyecto tiene git; registra resultados reales; clasifica findings; crea/enlaza cualquier RELATED-FOLLOW-UP; actualiza documentación local o propone conocimiento durable; ejecuta \`nilo generate\`, \`context:build\`, \`knowledge:doctor\` y \`validate\`; completa history/release/audit/close según el estado. Un fallo global ajeno se registra, no amplía el candidato.\n\n` +
    `En la entrega final informa unit/estado, archivos, pruebas, documentación PROJECT/ECOSYSTEM creada o propuesta, gates pendientes y si hubo commit, push, deploy o migración. Si algún paso obligatorio no pudo ejecutarse, no declares cierre: indica el comando y el bloqueo exactos.\n`;
  // `AGENTS.md` y `CLAUDE.md` son integraciones gestionadas desde `init`: la via
  // comun las reestampa. Un adapter en otra ruta no es de la instalacion y no
  // entra en su manifest.
  await writeManagedFile(destination, content);
  return { path: destination, sha256: sha256(content), policy: "harness-only",
    provider: provider.toLowerCase(), adapter: `${dynamic ? "global-dynamic" : "project-fixed"}-${provider.toLowerCase()}` };
}

