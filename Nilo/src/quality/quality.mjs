import { mkdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { changedPaths, candidate, git, workingTreePaths } from "#core/git";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { emptyCandidateCertification } from "#work/certification";
import { pinningReceipt } from "#work/history";
import { CERTIFYING_STATUSES } from "#work/unit-states";
import { blockContaining } from "#work/blocks";
import { unitLocations } from "#work/unit-storage";
import { readHarnessConfig } from "#install/install";
import { readTelemetry } from "#runtime/telemetry";
import { affectedWorkspaceNames, buildWorkspaceGraph, dependencyClosure, packageForPath, resolveScopePackage } from "#execution/workspace-graph";
import { isGlobalHealthCommand } from "#quality/quality-validations";
import { OperationCwdError, resolveOperationCwd } from "#execution/operation-cwd";
import { qualityPlanPath } from "#quality/plan-identity";
import { validWaivers, waivableCategories } from "#governance/quality-waiver";

const LEVEL = Object.freeze({ docs: 0, low: 1, medium: 2, high: 3, critical: 4, l5: 5 });
const COST = Object.freeze({ lint: "low", typecheck: "low", unit: "low", harness: "low", build: "medium",
  integration: "medium", coverage: "medium", security: "medium", e2e: "high", visual: "high", a11y: "medium", other: "medium" });
const DEFAULT_BUDGET_MS = Object.freeze({ docs: 60_000, low: 120_000, medium: 300_000, high: 900_000, critical: null, l5: null });

/**
 * Riesgo derivado de la ruta. Los patrones se escriben **en minúsculas** a
 * propósito: la ruta ya viene pasada por `toLowerCase()`.
 *
 * `\.Nilo` llevaba la `N` mayúscula del nombre real del directorio y por eso no
 * casaba nunca contra una ruta ya minusculizada. Un cambio en `.Nilo/` —el
 * manifiesto, la configuración de calidad, es decir el propio gobierno— caía al
 * `medium` genérico del final en vez de a `critical`. La dirección del fallo era
 * la peligrosa: relajaba en silencio los gates del único directorio cuyo diff
 * decide qué se audita y con qué autoridad.
 *
 * Los dos recortes vienen de `scopeRisk` en `#work/unit-definition`, que es la
 * misma regla aplicada al write-set declarado y que sí recibió el arreglo en su
 * día. Sin ellos las dos copias se contradecían sobre las mismas rutas: el
 * definidor de units aceptaba `low` para `.Nilo/docs/**` mientras el plan
 * derivaba `critical` del mismo cambio. Documentación es documentación viva
 * donde viva, y `.Nilo/work/**` es estado de plan, no configuración del arnés.
 */
function pathRisk(change) {
  const path = change.path.toLowerCase();
  if (change.status === "D" && /(test|spec)/.test(path)) return { level: "critical", reason: "test eliminado" };
  if (/^\.nilo\/docs(\/|$)/.test(path)) return { level: "docs", reason: "documentación" };
  if (/^\.nilo\/work(\/|$)/.test(path)) return { level: "medium", reason: "estado de plan del arnés" };
  if (/^(migrations?|database|infra|deploy|\.github\/workflows|harness|\.nilo)\//.test(path)) return { level: "critical", reason: "datos, infraestructura o gobierno" };
  if (/(auth|permission|security|secret|payment|billing|tenant)/.test(path)) return { level: "high", reason: "seguridad, autorización o dinero" };
  if (/\.(css|scss|sass|less)$/.test(path)) return { level: "low", reason: "presentación localizada" };
  if (/\.(md|mdx|txt)$/.test(path) || /^docs\//.test(path)) return { level: "docs", reason: "documentación" };
  if (/(api|schema|contract|integration|webhook)/.test(path)) return { level: "high", reason: "contrato o integración" };
  if (/(test|spec)/.test(path)) return { level: "medium", reason: "prueba" };
  return { level: "medium", reason: "código o ruta sin regla más específica" };
}

function surfacesFor(path) {
  const value = path.toLowerCase();
  const result = new Set();
  if (/\.(css|scss|sass|less)$/.test(value)) result.add("ui-style");
  if (/(auth|session|permission|tenant|idor)/.test(value)) { result.add("authentication-authorization"); result.add("security"); }
  if (/(api|schema|contract|webhook)/.test(value)) result.add("contract-api");
  if (/(database|migration|prisma|sql)/.test(value)) result.add("data");
  if (/(infra|deploy|cloudflare|\.github\/workflows)/.test(value)) result.add("infrastructure");
  if (/(shared|common|core)/.test(value)) result.add("shared-behavior");
  if (/(test|spec)/.test(value)) result.add("test-code");
  if (!result.size) result.add("local-code");
  return [...result];
}

function categoryFor(command, explicit) {
  if (explicit) return explicit;
  const value = command.toLowerCase();
  if (/typecheck|tsc/.test(value)) return "typecheck";
  if (/lint|eslint|biome/.test(value)) return "lint";
  if (/visual|screenshot/.test(value)) return "visual";
  if (/a11y|accessib|axe/.test(value)) return "a11y";
  if (/e2e|playwright|cypress/.test(value)) return "e2e";
  if (/integration/.test(value)) return "integration";
  if (/coverage|cov:/.test(value)) return "coverage";
  if (/security|audit|sast/.test(value)) return "security";
  if (/build|next build/.test(value)) return "build";
  if (/harness/.test(value)) return "harness";
  if (/test|vitest|jest|node --test/.test(value)) return "unit";
  return "other";
}

function maxRisk(values) {
  return values.reduce((best, value) => LEVEL[value] > LEVEL[best] ? value : best, "docs");
}

/**
 * Devuelve las validaciones declaradas menos la salud global del Harness.
 *
 * El filtro es silencioso y no muta el config: una configuración preexistente
 * que declaró `nilo validate` como validación se auto-cura en vez de
 * romper el plan, y lo excluido queda anotado en `global_health` para que la
 * omisión sea auditable en vez de invisible.
 */
function validationDefinitions(config, risk) {
  const rich = config.quality?.validations ?? [];
  const declared = rich.length
    ? rich.map((entry) => ({ ...entry, category: categoryFor(entry.command, entry.category) }))
    : (config.quality?.commands?.[risk] ?? []).map((command, index) => {
      const category = categoryFor(command);
      return { id: `${category}-${index + 1}-${sha256(command).slice(0, 8)}`, category, command };
    });
  const global = declared.filter((entry) => isGlobalHealthCommand(entry.command));
  return {
    definitions: declared.filter((entry) => !isGlobalHealthCommand(entry.command)),
    excluded: global.map((entry) => entry.id).sort(),
  };
}

/**
 * ¿Se puede *demostrar* que esta validación no ejerce nada del diff?
 *
 * La selección era por categoría y nunca miraba el `scope` declarado: en un
 * monorepo, un diff enteramente dentro de `apps/web` marcaba como `required` el
 * E2E de `apps/admin`. El propio `migrations.mjs` lo documentaba al dejar de
 * sembrar el auto-test del Harness en proyectos ajenos.
 *
 * Sub-seleccionar es peor que correr de más, así que la carga de la prueba va
 * en la dirección segura: sólo se degrada cuando el scope resuelve a un paquete
 * real del grafo y ese paquete no está en el cierre de afectados —que ya
 * incluye los dependientes, es decir, quien podría romperse por el cambio—.
 * Un scope que no resuelve, `.`, una lista o un repo de un solo paquete siguen
 * exactamente como antes. No saber nunca degrada.
 *
 * Se degrada a `recommended`, no a `prohibited`: el auditor puede seguir
 * añadiéndola con justificación.
 */
function provablyOutOfScope(scope, workspaceGraph, affectedWorkspaces, affectedPackages) {
  if (workspaceGraph.packages.length < 2) return false;
  // El paquete raíz recoge todo archivo que no cae dentro de un subpaquete, así
  // que "afecta a la raíz" significa en realidad "no sabemos de qué paquete es",
  // y su relación con los subpaquetes no está en el grafo de dependencias.
  if (affectedPackages.includes(".")) return false;
  const scoped = resolveScopePackage(workspaceGraph, scope);
  if (!scoped || scoped.path === ".") return false;
  return !affectedWorkspaces.transitive.includes(scoped.name);
}

function selection(validation, surfaces, risk, acceptance, outOfScope = false) {
  const category = validation.category;
  const auth = surfaces.includes("authentication-authorization") || surfaces.includes("security");
  const contract = surfaces.includes("contract-api") || surfaces.includes("shared-behavior");
  const styleOnly = surfaces.every((surface) => surface === "ui-style");
  const acceptanceText = acceptance.join(" ").toLowerCase();
  const required = new Set(["lint", "typecheck", "unit", "harness"]);
  if (["high", "critical", "l5"].includes(risk) || contract) required.add("integration");
  if (auth || surfaces.includes("data") || risk === "l5") required.add("security");
  if ((auth || contract || /e2e|end.to.end/.test(acceptanceText)) && !styleOnly) required.add("e2e");
  if (/visual/.test(acceptanceText)) required.add("visual");
  if (/accessib|a11y/.test(acceptanceText)) required.add("a11y");
  if (["high", "critical", "l5"].includes(risk)) required.add("build");
  if (required.has(category)) {
    if (outOfScope) {
      return { bucket: "recommended", trigger: "scope-not-affected",
        reason: `categoría ${category} requerida por riesgo/superficie, pero su scope ${validation.scope} no está entre los paquetes afectados ni entre sus dependientes` };
    }
    return { bucket: "required", reason: `categoría ${category} requerida por riesgo/superficie`, trigger: auth ? "auth-security" : contract ? "contract-shared" : `risk:${risk}` };
  }
  if (styleOnly && category === "e2e") return { bucket: "prohibited_unless_justified", reason: "cambio de estilo localizado no justifica regresión E2E general", trigger: "ui-style-only" };
  if (["e2e", "visual", "a11y", "coverage", "build", "integration", "security"].includes(category)) {
    return { bucket: "recommended", reason: `validación disponible pero no obligatoria para ${surfaces.join(",")}`, trigger: "available-nonrequired" };
  }
  return { bucket: "prohibited_unless_justified", reason: "sin relación determinista con el diff o aceptación", trigger: "no-impact-link" };
}

/**
 * Categorías obligatorias **con su procedencia**.
 *
 * La lista pelada de categorías no bastaba para actuar. Un plan
 * `CONFIGURATION_REQUIRED` decía `missing_required_categories: ["security"]` y
 * ahí se acababa: ni qué ruta del diff había pedido esa categoría, ni por qué
 * regla, ni cómo declararla. El operador quedaba adivinando frente a un gate
 * que no le hablaba, y la salida tentadora era bajar el riesgo hasta que el
 * gate callara.
 *
 * Cada entrada declara el disparador (`trigger`) y las superficies que lo
 * activaron, para que `remediationFor` pueda señalar los ficheros concretos en
 * vez de repetir la categoría.
 */
export function requiredQualityCategoryReasons(surfaces, risk, acceptance = []) {
  const text = acceptance.join(" ").toLowerCase();
  const entries = [];
  const add = (category, trigger, reason, triggering = []) => entries.push({ category, trigger, reason, surfaces: triggering });
  const matching = (values) => surfaces.filter((surface) => values.includes(surface));
  const highRisk = ["high", "critical", "l5"].includes(risk);

  if (risk !== "docs") add("unit", `risk:${risk}`, `todo candidato que no es documentación exige prueba unitaria (riesgo ${risk})`);

  const integrationSurfaces = matching(["data", "contract-api", "shared-behavior"]);
  if (highRisk) add("integration", `risk:${risk}`, `riesgo ${risk} exige prueba de integración`);
  if (integrationSurfaces.length) add("integration", "surface", `las superficies ${integrationSurfaces.join(", ")} exigen prueba de integración`, integrationSurfaces);

  const securitySurfaces = matching(["security", "authentication-authorization", "data"]);
  if (risk === "l5") add("security", "risk:l5", "riesgo l5 exige validación de seguridad");
  if (securitySurfaces.length) add("security", "surface", `las superficies ${securitySurfaces.join(", ")} exigen validación de seguridad`, securitySurfaces);

  if (surfaces.includes("authentication-authorization")) {
    add("e2e", "surface", "la superficie authentication-authorization exige regresión end-to-end", ["authentication-authorization"]);
  }
  if (/e2e|end.to.end/.test(text)) add("e2e", "acceptance", "la aceptación de la unit pide end-to-end");
  if (/visual/.test(text)) add("visual", "acceptance", "la aceptación de la unit pide validación visual");
  if (/accessib|a11y/.test(text)) add("a11y", "acceptance", "la aceptación de la unit pide accesibilidad");
  return entries;
}

export function requiredQualityCategories(surfaces, risk, acceptance = []) {
  return [...new Set(requiredQualityCategoryReasons(surfaces, risk, acceptance).map((entry) => entry.category))].sort();
}

/**
 * Qué hacer con un plan que no puede ejecutarse, en el mismo documento firmado.
 *
 * Nilo no inventa comandos de prueba —esa sigue siendo una decisión del
 * proyecto—, así que la plantilla deja el comando como un hueco explícito. Lo
 * que sí aporta es todo lo que el operador tendría que reconstruir a mano: la
 * regla que exige la categoría, los ficheros del diff que la dispararon y la
 * alternativa legítima de corregir un riesgo declarado por encima de su impacto
 * real.
 */
/**
 * Objetivo de la delegación que propone una validación. Es también la clave con
 * la que `next` reconoce esa delegación: una categoría, una propuesta.
 */
export function validationProposalObjective(category, paths = []) {
  const where = paths.length ? paths.slice(0, 5).join(", ") + (paths.length > 5 ? ", ..." : "") : "el diff del candidato";
  return `Proponer la validación ${category} para ${where}: comando real, infraestructura, fixtures y límites`;
}

export function isValidationProposal(objective, category) {
  return typeof objective === "string" && objective.startsWith(`Proponer la validación ${category} para `);
}

/**
 * Quién resuelve el hueco y en qué orden. El comando de prueba sólo lo conoce el
 * proyecto: el architect lo propone sobre el stack real, el propietario decide y
 * sólo entonces se registra. Nilo no ejecuta ni registra nada de esta secuencia.
 */
/**
 * Quién lleva una categoría que falta a una validación declarada: el architect
 * la propone sobre el stack real y el orchestrator registra lo propuesto. Hasta
 * 7.1.2 había entre medias una decisión del propietario (F1, 8.0.0).
 */
function rolePathFor(id, category, paths, declareWith) {
  return [
    { step: "propose", actor: "architect",
      // Con la decisión de skill que delegation:add exige: sin ella el paso fallaba al ejecutarlo (5.18.0, L1).
      command: `nilo delegation:add --session-id ID --id ${id} --role architect --agent-id ID `
        + `--objective "${validationProposalObjective(category, paths)}" --skill-decision none --skill-reason TEXT` },
    { step: "register", actor: "orchestrator", command: declareWith },
  ];
}

function remediationFor({ workItemId, missingCategories, reasons, classified, effectiveRisk, declaredRisk, derivedRisk, scope, hasRequired,
  waived = [], rejectedWaivers = [] }) {
  const categories = missingCategories.map((category) => {
    const why = reasons.filter((entry) => entry.category === category);
    const triggeringSurfaces = [...new Set(why.flatMap((entry) => entry.surfaces))].sort();
    const paths = triggeringSurfaces.length
      ? classified.filter((change) => change.surfaces.some((surface) => triggeringSurfaces.includes(surface)))
      : classified.filter((change) => change.level === effectiveRisk);
    const triggeringPaths = [...new Set(paths.map((change) => change.path))].sort();
    const rejected = rejectedWaivers.filter((entry) => entry.category === category).map(({ waiver_id, reason }) => ({ waiver_id, reason }));
    const declareWith = `nilo quality:validation:add --id ${category}-1 --category ${category} --scope ${scope}`
      + ' --command "<comando que propuso el architect>" --apply';
    return {
      category,
      required_by: why.map(({ trigger, reason }) => ({ trigger, reason })),
      triggering_surfaces: triggeringSurfaces,
      triggering_paths: triggeringPaths,
      declare_with: declareWith,
      role_path: rolePathFor(workItemId, category, triggeringPaths, declareWith),
      // Si la categoría no aplica, la exime el auditor independiente con su
      // motivo; un finding aceptado no lo hace (#57, S2 de 8.0.0).
      waive_with: `nilo quality:waive --id ${workItemId} --category ${category} --reason TEXT --claim-id UUID --owner AUDITOR`,
      ...(rejected.length ? { waiver_rejected: rejected } : {}),
    };
  });
  const alternatives = [];
  if (!hasRequired && !missingCategories.length) {
    alternatives.push("Ninguna validación declarada quedó seleccionada como requerida para este diff: "
      + "revisa el scope de las validaciones con quality:validation:list y quality:doctor.");
    if (waived.length) {
      alternatives.push(`Las categorías eximidas (${waived.map((entry) => entry.category).join(", ")}) no sustituyen a una validación: `
        + "el plan necesita al menos una validación requerida que ejecutar.");
    }
  }
  if (declaredRisk !== derivedRisk) {
    alternatives.push(`El riesgo efectivo ${effectiveRisk} sale de max(declarado ${declaredRisk}, derivado ${derivedRisk}). `
      + "Si el riesgo declarado está por encima del impacto real, corrígelo con work:risk y vuelve a planificar; "
      + "el derivado sale del diff y no se puede bajar a mano.");
  }
  return { missing_categories: categories, alternatives, doctor: "nilo quality:doctor" };
}

function dependenciesFor(validation, selected) {
  if (Array.isArray(validation.depends_on)) return [...new Set(validation.depends_on)].sort();
  if (["e2e", "visual", "a11y"].includes(validation.category)) {
    const build = selected.find((entry) => entry.category === "build" && entry.scope === validation.scope);
    return build ? [build.id] : [];
  }
  return [];
}

export function validationEvidenceIdentity(context, validation) {
  const evidenceContext = context.evidence_context ?? context;
  const body = {
    // Las units que se certifican con su bloque (8.1.0) son un solo candidato: la
    // misma validación sobre el mismo commit es la misma evidencia para todas.
    logical_candidate: context.certification_scope?.block ?? context.work_item_id,
    candidate_head: context.head ?? evidenceContext.head ?? null,
    execution_binding: evidenceContext.execution_binding ?? null,
    runner_fingerprint: evidenceContext.runner_fingerprint ?? null,
    candidate_surface_sha256: validation.surface_fingerprint,
    command: validation.command,
    scope: validation.scope,
    configuration_sha256: validation.config_fingerprint,
    dependency_sha256: validation.dependency_fingerprint,
    environment: context.environment,
    fixture: validation.fixture ?? context.fixture,
    environment_fingerprint: evidenceContext.environment_fingerprint ?? {},
    platform: evidenceContext.platform ?? `${process.platform}-${process.arch}`,
    node: evidenceContext.node ?? process.version,
  };
  return { body, sha256: sha256(body) };
}

/**
 * Único criterio de reúso de evidencia, compartido por el plan y el ejecutor.
 *
 * Estaban separados y no coincidían: el ejecutor exigía además que el veredicto
 * registrado fuera PASS, mientras el plan miraba sólo `exit_code === 0`. Con la
 * evidencia que 2.1.4 escribe al fallar el gate de cobertura
 * (`exit_code: 0`, `result_status: COVERAGE-UNPROVEN`), el plan declaraba
 * `reusable_evidence: [...]` y `must_execute: []` para una validación que el
 * ejecutor sí volvía a correr. El gate aguantaba, pero el documento firmado con
 * `plan_sha256` que lee el auditor decía que no había nada que ejecutar.
 *
 * Se exige `result_status: "PASS"` explícito: una evidencia que no declara su
 * propio veredicto no puede firmar uno ajeno, y el coste de no reusarla es
 * volver a ejecutar.
 */
export function reusableEvidence(previous, identitySha256, { role = null } = {}) {
  if (!previous || previous.identity_sha256 !== identitySha256) return false;
  if (previous.exit_code !== 0 || previous.result_status !== "PASS") return false;
  // El auditor no hereda la evidencia del implementador: sería auto-certificación.
  return role !== "auditor" || previous.role === "auditor";
}

async function validationBudget(root, risk) {
  const samples = (await readTelemetry(root)).filter((event) => event.operation_type === "validation" && event.risk === risk && Number.isFinite(event.duration_ms));
  const totals = new Map();
  for (const event of samples) totals.set(`${event.work_item_id}:${event.run_id}`, (totals.get(`${event.work_item_id}:${event.run_id}`) ?? 0) + event.duration_ms);
  const values = [...totals.values()].sort((a, b) => a - b);
  if (values.length >= 5) {
    const percentile = (ratio) => values[Math.min(values.length - 1, Math.ceil(values.length * ratio) - 1)];
    return { expected_ms: Math.ceil(percentile(0.95) * 1.15), p50_ms: percentile(0.5), p90_ms: percentile(0.9), p95_ms: percentile(0.95),
      source: "historical-p95-plus-15-percent", sample_size: values.length, cold_start: false, hard_timeout: false };
  }
  return { expected_ms: DEFAULT_BUDGET_MS[risk], p50_ms: null, p90_ms: null, p95_ms: null,
    source: "conservative-cold-start", sample_size: values.length, cold_start: true, hard_timeout: false };
}

/**
 * Por qué no se pudo construir el plan de un candidato: sin base, un repo de
 * diff inválido, sin diff o un plan fijado por un recibo, con un código estable.
 * Un llamador que explique el hueco en vez de fallar atrapa sólo este tipo;
 * cualquier otro error es un defecto y se propaga.
 */
export class QualityPlanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "QualityPlanError";
    this.code = code;
  }
}

/**
 * Estados de una unit que ya entregó su trabajo a auditoría o la pasó: lo que
 * cambió está en el candidato con que se certifica el resto de su bloque.
 */
const DELIVERED = new Set([...CERTIFYING_STATUSES, "DONE"]);

/**
 * La regresión del bloque (7.1.0).
 *
 * La suite `unit` del proyecto corría en la certificación de cada unit de
 * código, cambiara lo que cambiara: la aceptación de la unit ya prueba lo suyo,
 * y la suite, que busca regresiones en todo lo demás, se repetía unit tras unit.
 * Ahora la corre una vez el bloque: la exige la certificación de una unit sólo
 * si ninguna otra unit de su bloque sigue en desarrollo. Las demás la difieren
 * y certifican con su aceptación.
 *
 * La regla no necesita lock: la última unit del bloque en llegar a auditoría ve
 * a las demás entregadas y la corre, sobre un HEAD que ya tiene su trabajo. Dos
 * que llegan a la vez se ven entregadas y la corren las dos: se puede repetir,
 * nunca saltar. Una unit que vuelve a desarrollo tras un FAIL deja de contar
 * como entregada, y su nueva entrega vuelve a decidir.
 *
 * Sólo difiere una unit de código, cuya aceptación corrió el auditor. Sin árbol,
 * o sola en su bloque, no hay nada que diferir: no saber nunca relaja.
 */
async function blockRegression(root, initiativeId, item) {
  if (item.kind !== "code" || !initiativeId) return null;
  const block = await blockContaining(root, initiativeId, item.id);
  const units = block?.units ?? [];
  if (units.length < 2) return null;
  const locations = await unitLocations(root);
  // Una unit archivada ya terminó; una que no está en ningún sitio no tiene trabajo que esperar.
  const developing = units.filter((unit) => unit !== item.id && locations.has(unit) && !DELIVERED.has(locations.get(unit).item.status));
  return { initiative_id: initiativeId, block: block.path, units, developing, closes_block: developing.length === 0 };
}

export async function buildQualityPlan({ project = ".", diffProject = null, id, base, head = "HEAD", behavior = id, environment = "unspecified", fixture = "default",
  certificationScope = null }) {
  const root = await resolveProject(project);
  // El repositorio de gobierno conserva estado y autoridad; el de diff es una
  // entrada explícita y no se deduce del write_set.
  const diffRoot = diffProject ? await resolveProject(diffProject) : root;
  const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
  if (!base) throw new QualityPlanError("QUALITY-PLAN-BASE-REQUIRED", "quality:plan requiere --base");
  let changes;
  try { changes = changedPaths(diffRoot, base, head); }
  catch (error) { throw new QualityPlanError("QUALITY-DIFF-PROJECT-INVALID", `QUALITY-DIFF-PROJECT-INVALID: ${diffRoot}: ${error.message}`); }
  let emptyCandidate = null;
  if (!changes.length) {
    // El developer puede entregar con el árbol sin commitear (`code:run` lo
    // acepta), pero el plan mide `base..head`: sin commit no hay diff que medir.
    const uncommitted = head === "HEAD" ? workingTreePaths(diffRoot).filter((path) => !path.startsWith(".Nilo/")) : [];
    if (uncommitted.length) {
      const shown = uncommitted.slice(0, 5).join(", ") + (uncommitted.length > 5 ? `, … (+${uncommitted.length - 5})` : "");
      throw new QualityPlanError("QUALITY-CANDIDATE-UNCOMMITTED", `No hay diff entre ${base} y ${head}: el candidato tiene cambios sin commitear (${shown}). `
        + "Haz commit del candidato dentro del write-set de la unit y repite quality:plan.");
    }
    // Una entrega vacía sólo se certifica si el PASS cerrado del code-run la
    // identifica como tal. No se generaliza a cualquier base==head: sin esa
    // evidencia seguiría siendo indistinguible de una base equivocada.
    emptyCandidate = diffRoot === root ? await emptyCandidateCertification(root, id, { base, head }) : null;
    if (!emptyCandidate?.ok) throw new QualityPlanError("QUALITY-NO-DIFF", `No hay diff entre ${base} y ${head}`);
  }
  const workspaceGraph = await buildWorkspaceGraph(diffRoot);
  const classified = changes.map((change) => {
    const workspace = packageForPath(workspaceGraph, change.path);
    return { ...change, ...pathRisk(change), surfaces: surfacesFor(change.path), package: workspace?.path ?? ".", workspace: workspace?.name ?? "." };
  });
  const derivedRisk = maxRisk(classified.map((change) => change.level));
  const effectiveRisk = maxRisk([derivedRisk, item.risk]);
  const config = await readHarnessConfig(root);
  const validationSurface = [...new Set(classified.flatMap((change) => change.surfaces))].sort();
  const affectedWorkspaces = affectedWorkspaceNames(workspaceGraph, changes.map((change) => change.path));
  const affectedPackages = [...new Set(classified.map((change) => change.package))].sort();
  const { definitions, excluded: excludedGlobalHealth } = validationDefinitions(config, effectiveRisk);
  const candidateHead = candidate(diffRoot, head);
  const environmentAllowlist = [...new Set(config.quality?.evidence?.environment_allowlist ?? [])].sort();
  const environmentFingerprint = Object.fromEntries(environmentAllowlist.map((name) => [name, process.env[name] === undefined ? null : sha256(process.env[name])]));
  const selected = definitions.map((definition) => {
    const scope = definition.scope ?? affectedPackages.join(",");
    const outOfScope = provablyOutOfScope(scope, workspaceGraph, affectedWorkspaces, affectedPackages);
    const choice = selection({ ...definition, scope }, validationSurface, effectiveRisk, item.acceptance, outOfScope);
    const scopeParts = scope.split(",");
    const scopedNames = workspaceGraph.packages.filter((entry) => scopeParts.includes(entry.name) || scopeParts.includes(entry.path)).map((entry) => entry.name);
    const dependencyNames = dependencyClosure(workspaceGraph, scopedNames);
    const relevant = classified.filter((change) => scope === "." || dependencyNames.includes(change.workspace)
      || scopeParts.some((prefix) => prefix === "." || change.path.startsWith(`${prefix}/`)));
    const files = relevant.length ? relevant : classified;
    const fingerprint = files.map((change) => ({ path: change.path, status: change.status,
      blob: change.status.startsWith("D") ? "deleted" : git(diffRoot, ["rev-parse", `${candidateHead.commit_sha}:${change.path}`], { optional: true }) ?? "missing" }));
    const dependencyState = {
      packages: workspaceGraph.packages.filter((entry) => dependencyNames.includes(entry.name)).map((entry) => ({ name: entry.name, manifest_sha256: entry.manifest_sha256 })),
      lockfiles: workspaceGraph.lockfiles,
      toolchain_files: workspaceGraph.toolchain_files,
    };
    return {
      id: definition.id,
      category: definition.category,
      scope,
      cwd: definition.cwd ?? null,
      // Dónde correrá: se resuelve abajo, una vez, con la regla de `operation-cwd` (E1).
      resolved_cwd: null,
      command: definition.command,
      reason: choice.reason,
      trigger: choice.trigger,
      estimated_cost_class: definition.estimated_cost_class ?? COST[definition.category] ?? "medium",
      resources: [...new Set(definition.resources ?? [])].sort(),
      cpu_units: definition.cpu_units ?? 1,
      memory_mb: definition.memory_mb ?? 512,
      priority: definition.priority ?? 0,
      runner: definition.runner ?? "default",
      retry: definition.retry ?? { infra: 0, flaky: 0 },
      depends_on: Array.isArray(definition.depends_on) ? [...new Set(definition.depends_on)].sort() : undefined,
      service: definition.service ?? null,
      coverage: definition.coverage ?? null,
      fixture: definition.fixture ?? fixture,
      selection_bucket: choice.bucket,
      surface_fingerprint: sha256(fingerprint),
      dependency_packages: dependencyNames,
      dependency_fingerprint: sha256(dependencyState),
      config_fingerprint: sha256(definition),
    };
  });
  for (const validation of selected) validation.depends_on = dependenciesFor(validation, selected);
  for (const validation of selected) {
    const at = { id: `validación ${validation.id}`, scope: validation.scope, cwd: validation.cwd };
    const resolveCwd = async (command) => {
      try { return await resolveOperationCwd(diffRoot, workspaceGraph, { ...at, command }); }
      catch (error) {
        if (error instanceof OperationCwdError) throw new QualityPlanError(error.code, error.message);
        throw error;
      }
    };
    validation.resolved_cwd = await resolveCwd(validation.command);
    if (validation.service) {
      validation.service_resolved_cwd = { start: await resolveCwd(validation.service.start_command),
        stop: validation.service.stop_command ? await resolveCwd(validation.service.stop_command) : null };
    }
  }
  const identityContext = { work_item_id: id, ...(certificationScope ? { certification_scope: certificationScope } : {}), environment, fixture, environment_fingerprint: environmentFingerprint,
    head: candidateHead, platform: `${process.platform}-${process.arch}`, node: process.version };
  for (const validation of selected) {
    const identity = validationEvidenceIdentity(identityContext, validation);
    validation.evidence_identity = identity.sha256;
    const evidencePath = join(harnessPaths(root).validationEvidence, `${identity.sha256}.json`);
    const evidence = (await exists(evidencePath)) ? await readJson(evidencePath) : null;
    validation.reuse_candidate = reusableEvidence(evidence, identity.sha256);
  }
  const regression = await blockRegression(root, initiativeId, item);
  const allReasons = requiredQualityCategoryReasons(validationSurface, effectiveRisk, item.acceptance);
  const deferredCategories = regression && !regression.closes_block && allReasons.some((entry) => entry.category === "unit")
    ? [{ category: "unit", until: "block-close", block: regression.block, developing_units: regression.developing, covered_by: "acceptance" }] : [];
  const deferred = new Set(deferredCategories.map((entry) => entry.category));
  for (const validation of selected) {
    if (validation.selection_bucket !== "required" || !deferred.has(validation.category)) continue;
    Object.assign(validation, { selection_bucket: "recommended", trigger: "block-regression-deferred",
      reason: `la suite ${validation.category} corre al cerrar el bloque ${regression.block}: siguen en desarrollo ${regression.developing.join(", ")}; esta unit certifica con su aceptación` });
  }
  const categoryReasons = allReasons.filter((entry) => !deferred.has(entry.category));
  const requiredCategories = [...new Set(categoryReasons.map((entry) => entry.category))].sort();
  // Una categoría obligatoria sólo deja de exigirse con la excepción firmada por
  // el propietario para este candidato (#57), falte su validación o no pueda
  // pasar en este entorno (#59); un finding aceptado no basta. Sus validaciones
  // requeridas quedan como recomendadas: siguen disponibles como dependencia.
  const waivable = waivableCategories({ required_categories: requiredCategories,
    required: selected.filter((entry) => entry.selection_bucket === "required") });
  const waivers = waivable.length ? await validWaivers(root, id, candidateHead) : { waived: new Map(), rejected: [] };
  const waived = waivable.filter((category) => waivers.waived.has(category));
  for (const validation of selected) {
    if (validation.selection_bucket !== "required" || !waived.includes(validation.category)) continue;
    const waiver = waivers.waived.get(validation.category);
    Object.assign(validation, { selection_bucket: "recommended", trigger: "waiver",
      reason: `categoría ${validation.category} eximida por el ${waiver.decided_by?.role ?? "auditor"} ${waiver.decided_by?.agent_id ?? ""} (excepción ${waiver.waiver_id}): ${waiver.reason}` });
  }
  const buckets = { required: [], recommended: [], prohibited_unless_justified: [] };
  for (const validation of selected) buckets[validation.selection_bucket].push(validation);
  for (const value of Object.values(buckets)) value.sort((a, b) => a.id.localeCompare(b.id));
  const uncovered = requiredCategories.filter((category) => !buckets.required.some((entry) => entry.category === category));
  const waivedCategories = waived.map((category) => ({ ...waivers.waived.get(category),
    validations: buckets.recommended.filter((entry) => entry.trigger === "waiver" && entry.category === category).map((entry) => entry.id) }));
  const missingCategories = uncovered.filter((category) => !waivers.waived.has(category));
  const ready = !missingCategories.length && (buckets.required.length || effectiveRisk === "docs" || deferredCategories.length);
  const generatedAt = git(diffRoot, ["show", "-s", "--format=%cI", candidateHead.commit_sha]);
  const body = {
    schema_version: "2.0.0", work_item_id: id, behavior, environment, fixture,
    validation_scope: "candidate-diff-and-direct-acceptance-only", acceptance: item.acceptance,
    global_health: { command: "nilo validate", candidate_effect: "none", excluded_validations: excludedGlobalHealth },
    base_sha: candidate(diffRoot, base).commit_sha, head: candidateHead,
    diff_project: { root: diffRoot, governance_root: root, base_sha: candidate(diffRoot, base).commit_sha, head: candidateHead }, risk: effectiveRisk,
    declared_risk: item.risk, derived_risk: derivedRisk, effective_risk: effectiveRisk,
    ...(emptyCandidate ? { candidate_mode: "verified-empty-code-run", empty_candidate: { run_id: emptyCandidate.run_id, auditor_agent: emptyCandidate.agent_id } } : {}),
    changed_files: classified.map(({ status, path }) => ({ status, path })),
    affected_packages: affectedPackages, affected_workspaces: affectedWorkspaces, workspace_graph: workspaceGraph,
    validation_surface: validationSurface, impact_map: classified,
    evidence_context: { environment_fingerprint: environmentFingerprint, platform: `${process.platform}-${process.arch}`, node: process.version },
    ...buckets,
    required_categories: requiredCategories, missing_required_categories: missingCategories,
    // Sólo con excepciones: un plan sin ellas conserva sus bytes de siempre.
    ...(waivedCategories.length ? { waived_categories: waivedCategories } : {}),
    // Sólo en un bloque de varias units: el plan de una unit sola no cambia.
    ...(regression ? { block_regression: { block: regression.block, units: regression.units, closes_block: regression.closes_block } } : {}),
    ...(deferredCategories.length ? { deferred_categories: deferredCategories } : {}),
    // Sólo al certificar un bloque entero: el plan de una unit por su cuenta conserva sus bytes.
    ...(certificationScope ? { certification_scope: certificationScope } : {}),
    remediation: ready ? null : remediationFor({
      workItemId: id, missingCategories, reasons: categoryReasons, classified, effectiveRisk,
      declaredRisk: item.risk, derivedRisk, scope: affectedPackages.join(","),
      hasRequired: Boolean(buckets.required.length), waived: waivedCategories, rejectedWaivers: waivers.rejected,
    }),
    revalidation: {
      previously_failed: [...new Set((await readTelemetry(root, id)).filter((event) => event.operation_type === "validation" && event.exit_code !== 0).map((event) => event.validation_id))].sort(),
      reusable_evidence: selected.filter((entry) => entry.reuse_candidate).map((entry) => entry.id).sort(),
      must_execute: buckets.required.filter((entry) => !entry.reuse_candidate).map((entry) => entry.id).sort(),
    },
    validation_budget: await validationBudget(root, effectiveRisk),
    commands: buckets.required.map((entry) => entry.command),
    status: ready ? "READY" : "CONFIGURATION_REQUIRED",
    generated_at: generatedAt,
  };
  const plan = { ...body, plan_sha256: sha256(body) };
  const path = qualityPlanPath(root, id);
  // Un recibo PASS fija los bytes de este fichero (#55). Para el mismo
  // candidato y la misma base, el plan fijado es la respuesta; otra base
  // sería otro plan y dejaría el recibo sin valor. Otro candidato ya lo invalidó.
  const pinnedBy = await pinningReceipt(root, id, relative(root, path).replaceAll("\\", "/"));
  const pinned = pinnedBy ? await readJson(path) : null;
  if (pinned && sha256(pinned.head) === sha256(candidateHead)) {
    if (pinned.base_sha === body.base_sha) return { path, plan: pinned, pinned_by: pinnedBy };
    throw new QualityPlanError("QUALITY-PLAN-PINNED", `QUALITY-PLAN-PINNED: el Quality Plan de ${id} (base ${pinned.base_sha}) ya lo fija el audit receipt PASS ${pinnedBy} `
      + `para este candidato; reescribirlo con la base ${body.base_sha} invalidaría la certificación. No se escribió nada. `
      + `Si la unit está lista para cerrar: nilo close:prepare --id ${id} --claim-id UUID --owner OWNER --audit-receipt ${pinnedBy}`);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeJsonAtomic(path, plan);
  return { path, plan };
}
