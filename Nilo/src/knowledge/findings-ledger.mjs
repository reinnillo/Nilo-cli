import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, scopedRelativePath, underRoot } from "#core/paths";
import { withLock } from "#core/lock";
import { p, t } from "#core/texts";
import { SENSITIVE_NAMES, containsSensitiveMaterial } from "#core/untrusted-text";
import { describeFragments, technicalFragments } from "#core/plain-language";
import { probeParams, readProbe } from "#knowledge/probes";
import { currentRun } from "#knowledge/exploration-runs";
import { openModelInspection } from "#knowledge/inspection-runs";

/**
 * Los hallazgos de la exploración (E1, 18.0.0). No son los hallazgos de
 * auditoría de `#governance/findings`, que juzgan el candidato de una unit:
 * éstos dicen qué hay en el ecosistema y con qué prueba.
 *
 * Hasta 17.0.0 una conclusión no exigía prueba: «muerto», «duplicado» o
 * «publicado sin registrar» serían prosa de un agente, y nada impedía declarar
 * algo muerto por su nombre (`-old`) o por su fecha. Aquí cada hallazgo es
 * estructurado y cada clase exige su evidencia: sondas registradas con
 * resultado (una `unavailable` no prueba nada) o `ruta:línea` con el hash del
 * fichero, como cita la memoria. Lo que no tiene la evidencia de su clase se
 * rechaza; si no se pudo probar, se registra como `no-verificado` con lo que
 * faltó.
 *
 * Lo que el propietario va a leer (qué es, la prueba y qué pasa si se quita) se
 * escribe en palabras de todos los días y se comprueba al registrarlo: el
 * Human-Gate lo compone de estos campos (G1) y no puede fallar después.
 */

export const FINDINGS_DIRECTORY = ".Nilo/exploration/findings";
export const FINDING_SCHEMA_VERSION = "1.0.0";
export const FINDING_ID = /^H-\d{3,}$/;

/** Las categorías de detección, en el orden del método: las once de 18.0.0 y la organización del código (A2, 22.8.0). */
export const FINDING_CATEGORIES = Object.freeze([
  "publicado-sin-registrar", "migracion-a-mano", "ruta-del-proxy", "servicio-duplicado", "pieza-sin-uso", "definicion-que-miente",
  "programa-cumplido", "programa-peligroso", "documentacion-que-engana", "resto", "seguridad", "arquitectura-del-codigo",
]);

/** Las dimensiones de la exploración, cada una con las categorías que detecta (E2). */
export const DIMENSIONS = Object.freeze({
  topologia: Object.freeze({ get title() { return t("Topología: rutas del proxy y servicios duplicados"); }, categories: ["ruta-del-proxy", "servicio-duplicado"],
    probes: ["proxy", "ports", "containers", "processes", "traffic", "http"] }),
  despliegue: Object.freeze({ get title() { return t("Despliegue y entornos: lo publicado sin registrar y las definiciones que mienten"); },
    categories: ["publicado-sin-registrar", "definicion-que-miente"], probes: ["inventory", "containers", "compare", "definitions", "processes"] }),
  datos: Object.freeze({ get title() { return t("Datos: migraciones aplicadas a mano"); }, categories: ["migracion-a-mano"], probes: ["schema", "containers"] }),
  // La organización del código de cada app (A2, 22.8.0): su forma, las carpetas que mezclan de todo y las importaciones que cruzan fronteras.
  arquitectura: Object.freeze({ get title() { return t("Arquitectura: servicios, repos, cómo se comunican y cómo se organiza el código de cada app"); },
    categories: ["arquitectura-del-codigo"], probes: ["inventory", "containers", "ports", "proxy"] }),
  pruebas: Object.freeze({ get title() { return t("Pruebas: qué valida el proyecto y qué le falta"); }, categories: [], probes: ["inventory"] }),
  practicas: Object.freeze({ get title() { return t("Prácticas: la documentación y las instrucciones que engañan"); }, categories: ["documentacion-que-engana"],
    probes: ["inventory", "ports"] }),
  metodologia: Object.freeze({ get title() { return t("Metodología: cómo se trabaja y se entrega"); }, categories: [], probes: ["inventory"] }),
  seguridad: Object.freeze({ get title() { return t("Seguridad y dependencias: secretos y CSP"); }, categories: ["seguridad"], probes: ["inventory", "traffic", "http", "proxy"] }),
  interfaz: Object.freeze({ get title() { return t("Interfaz: lo que ve el usuario (UI/UX)"); }, categories: [], probes: ["inventory", "http"] }),
  // Los archivos que acumulan (C1, 22.8.0): los mide sin modelo nilo inspect con el historial de las units.
  estructura: Object.freeze({ get title() { return t("Estructura: los archivos que acumulan cambios de muchas tareas"); }, categories: [], probes: ["inventory"] }),
  operacion: Object.freeze({ get title() { return t("Operación: piezas sin uso, programas de una sola vez, programas peligrosos y restos"); },
    categories: ["pieza-sin-uso", "programa-cumplido", "programa-peligroso", "resto"],
    probes: ["inventory", "containers", "processes", "ports", "schedules", "storage", "traffic", "usage", "definitions"] }),
});
export const DIMENSION_IDS = Object.freeze(Object.keys(DIMENSIONS));

/**
 * Los grupos de dimensiones (E1, 20.0.0): un explorador por grupo. Hasta 19.x
 * había uno por dimensión, diez arranques que volvían a leer el inventario y la
 * guía cada uno; los grupos juntan las dimensiones que usan las mismas sondas.
 */
export const EXPLORATION_GROUPS = Object.freeze({
  infraestructura: Object.freeze({ get title() { return t("Infraestructura: topología, despliegue y operación"); }, dimensions: Object.freeze(["topologia", "despliegue", "operacion"]) }),
  "datos-seguridad": Object.freeze({ get title() { return t("Datos y seguridad"); }, dimensions: Object.freeze(["datos", "seguridad"]) }),
  codigo: Object.freeze({ get title() { return t("Código: arquitectura, pruebas, metodología, prácticas, interfaz y estructura"); },
    dimensions: Object.freeze(["arquitectura", "pruebas", "metodologia", "practicas", "interfaz", "estructura"]) }),
});
export const EXPLORATION_GROUP_IDS = Object.freeze(Object.keys(EXPLORATION_GROUPS));

export const FINDING_CLASSES = Object.freeze(["vigente", "publicado-sin-registrar", "trabajo-ajeno", "muerto", "duplicado", "caida-o-exposicion",
  "falsa-alarma", "no-verificado", "mejora", "fallo"]);
export const FINDING_SEVERITIES = Object.freeze(["critica", "alta", "media", "baja"]);
/** Qué toca lo que propone un hallazgo que muta: decide dónde se limpia (C1). */
export const FINDING_EFFECTS = Object.freeze(["repositorio", "produccion", "datos", "vivo"]);
/**
 * De quién es lo encontrado (EI2, 1.8.0). Las sondas de puertos, procesos,
 * contenedores, tareas y almacenamiento ven la máquina entera: lo que no tiene
 * relación con el proyecto se cuenta aparte, como un dato, sin gravedad y sin
 * proponer nada. Sin decirlo es del proyecto, que es también lo que vale en la duda.
 */
export const FINDING_OWNERS = Object.freeze(["proyecto", "equipo"]);
export const ofMachine = (finding) => finding.belongs_to === "equipo";
/** Lo del equipo sólo se cuenta: lo que se vio, o lo que no se pudo comprobar. */
const MACHINE_CLASSES = Object.freeze(["vigente", "no-verificado"]);

/** La ventana de tráfico sin personas que exige «muerto». */
export const DEAD_WINDOW_DAYS = 7;

const LIFE_PROBES = new Set(["processes", "ports", "containers"]);
/** Las clases que dicen qué limpiar: siempre de una categoría de detección. */
const CLEANUP_CLASSES = new Set(["publicado-sin-registrar", "trabajo-ajeno", "muerto", "duplicado", "caida-o-exposicion"]);
const PLAIN_FIELDS = ["title", "proof", "consequence"];

/**
 * La evidencia que exige cada clase, sobre las sondas con resultado que cita.
 * Devuelve lo que falta, o `[]`. Es la única definición de la regla.
 */
const CLASS_EVIDENCE = Object.freeze({
  "publicado-sin-registrar": (probes) => (probes.some((probe) => probe.type === "compare" && probe.summary?.equal === true) ? []
    : [t("una sonda compare con huellas iguales entre el repo y lo que corre")]),
  "trabajo-ajeno": (probes) => (probes.some((probe) => probe.type === "compare" && probe.summary?.equal === false && probe.summary?.file_sha256 && probe.summary?.target_sha256) ? []
    : [t("una sonda compare con huellas distintas entre el repo y lo que corre")]),
  muerto: (probes) => {
    const missing = [];
    if (!probes.some((probe) => LIFE_PROBES.has(probe.type))) missing.push(t("una sonda de vida (processes, ports o containers)"));
    const traffic = probes.filter((probe) => probe.type === "traffic");
    if (!traffic.length) missing.push(t`una sonda de tráfico de ${DEAD_WINDOW_DAYS} días o más`);
    else if (!traffic.some((probe) => Number(probe.summary?.window_days) >= DEAD_WINDOW_DAYS && Number(probe.summary?.coverage?.days) >= DEAD_WINDOW_DAYS)) {
      missing.push(t`una sonda de tráfico cuyos logs cubran ${DEAD_WINDOW_DAYS} días o más (las citadas cubren menos)`);
    } else if (!traffic.some((probe) => Number(probe.summary?.window_days) >= DEAD_WINDOW_DAYS && Number(probe.summary?.coverage?.days) >= DEAD_WINDOW_DAYS
      && probe.summary?.people === 0)) missing.push(t`una ventana de ${DEAD_WINDOW_DAYS} días sin peticiones de personas (la citada las tiene)`);
    return missing;
  },
  duplicado: (probes) => {
    const missing = [];
    if (!probes.some((probe) => LIFE_PROBES.has(probe.type))) missing.push(t("una sonda de vida que muestre las dos instancias"));
    if (probes.filter((probe) => probe.type === "traffic").length < 2) missing.push(t("la sonda de tráfico de cada instancia (dos o más)"));
    return missing;
  },
  "caida-o-exposicion": (probes) => {
    const missing = [];
    if (!probes.some((probe) => probe.type === "proxy")) missing.push(t("la sonda proxy con la ruta"));
    if (!probes.some((probe) => probe.type === "ports" || probe.type === "http")) missing.push(t("la sonda de su puerto (ports, o http para ver quién responde)"));
    return missing;
  },
  "falsa-alarma": (probes) => (probes.length ? [] : [t("la sonda que lo desmiente")]),
  vigente: (probes, files) => (probes.length || files.length ? [] : [t("una evidencia: una sonda o ruta:línea")]),
  mejora: (probes, files) => (probes.length || files.length ? [] : [t("una evidencia: una sonda o ruta:línea")]),
  "no-verificado": () => [],
  // Una comprobación del proyecto que falla (I1, 21.7.0): su prueba es la comprobación misma, y sólo la corre Nilo.
  fallo: () => [t("la comprobación que falla, que sólo registra nilo inspect")],
});

function findingError(code, detail) {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
}

const text = (value) => (typeof value === "string" ? value.trim() : "");

/** `ruta:línea` dentro de la instalación, con el hash del fichero de ahora. */
async function fileEvidence(root, raw, problems) {
  const match = /^(.+):(\d+)$/.exec(String(raw ?? "").trim());
  if (!match) { problems.push(t`la evidencia ${JSON.stringify(raw)} no es ruta:línea`); return null; }
  let path;
  try { path = scopedRelativePath(match[1].replaceAll("\\", "/").replace(/^\.\//, ""), t("evidencia")); } catch (error) { problems.push(error.message); return null; }
  if (path.split("/").some((segment) => SENSITIVE_NAMES.test(segment))) {
    problems.push(t`${path} es un fichero sensible: no se cita por su contenido; prueba lo que haga falta con una sonda (su huella la da el inventario)`);
    return null;
  }
  let content;
  try {
    const absolute = underRoot(root, path);
    if (!(await stat(absolute)).isFile()) throw new Error(t("no es un fichero"));
    content = await readFile(absolute);
  } catch { problems.push(t`${path} no es un fichero de la instalación`); return null; }
  const line = Number(match[2]);
  const count = content.toString("utf8").split(/\r?\n/).length;
  if (line < 1 || line > count) { problems.push(t`${path} no tiene la línea ${line} (tiene ${count})`); return null; }
  return { file: path, line, sha256: sha256(content) };
}

/**
 * Valida un hallazgo tal como llega y lo deja en su forma guardada, o lanza con
 * todos los problemas juntos. `input.evidence` es una lista de `{ probe }` y de
 * `{ source: "ruta:línea" }` (o `{ file, line }`).
 */
export async function normalizeFinding(root, input, { ownerReads = false } = {}) {
  const problems = [];
  const value = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const dimension = text(value.dimension);
  if (!DIMENSION_IDS.includes(dimension)) problems.push(t`dimension es una de ${DIMENSION_IDS.join(", ")}`);
  const kind = text(value.class);
  if (!FINDING_CLASSES.includes(kind)) problems.push(t`class es una de ${FINDING_CLASSES.join(", ")}`);
  const category = value.category === undefined || value.category === null ? null : text(value.category);
  if (category === null && (CLEANUP_CLASSES.has(kind) || value.mutates === true)) {
    problems.push(t`un hallazgo ${kind || t("que muta")} es de una categoría de detección (${FINDING_CATEGORIES.join(", ")})`);
  }
  if (category !== null && !FINDING_CATEGORIES.includes(category)) problems.push(t`category es una de ${FINDING_CATEGORIES.join(", ")}`);
  else if (category !== null && DIMENSIONS[dimension] && !DIMENSIONS[dimension].categories.includes(category)) {
    problems.push(t`${category} no es una categoría de ${dimension} (${DIMENSIONS[dimension].categories.join(", ") || t("no detecta ninguna: sus hallazgos van sin categoría")})`);
  }
  const owner = value.belongs_to === undefined || value.belongs_to === null ? "proyecto" : text(value.belongs_to);
  if (!FINDING_OWNERS.includes(owner)) problems.push(t`belongs_to es ${FINDING_OWNERS.join(t(" o "))}`);
  const machine = owner === "equipo";
  const relation = text(value.relation);
  if (machine) {
    if (relation.length < 3) problems.push(t("lo del equipo dice en relation qué se miró para saber que el proyecto no lo usa (rutas, puertos que declara, contenedores suyos)"));
    if (!MACHINE_CLASSES.includes(kind)) problems.push(t`lo del equipo se registra como ${MACHINE_CLASSES.join(t(" o "))}: es un dato, no un problema del proyecto`);
    if (value.mutates === true) problems.push(t("lo del equipo no propone cambios: no es del proyecto"));
  }
  // Lo del equipo no lleva gravedad: medirla es decir que es un problema del proyecto.
  const severity = machine ? null : text(value.severity);
  if (!machine && !FINDING_SEVERITIES.includes(severity)) problems.push(t`severity es una de ${FINDING_SEVERITIES.join(", ")}`);
  for (const field of ["subject", "title", "proof", "impact", "action"]) if (text(value[field]).length < 3) problems.push(t`${field} es obligatorio`);
  if (text(value.title).length > 160) problems.push(t("title es una frase corta (160 caracteres como mucho): el detalle va en impact"));
  const mutates = value.mutates === true;
  const effect = value.effect === undefined || value.effect === null ? null : text(value.effect);
  const deletes = value.deletes === true;
  if (mutates) {
    if (!FINDING_EFFECTS.includes(effect)) problems.push(t`un hallazgo que muta declara effect: ${FINDING_EFFECTS.join(", ")}`);
    if (text(value.consequence).length < 3) problems.push(t("un hallazgo que muta dice en consequence qué pasa si se quita"));
  } else if (effect !== null || deletes) problems.push(t("effect y deletes sólo van en un hallazgo que muta (mutates: true)"));
  if (kind === "mejora" && mutates) problems.push(t("una mejora no muta en la limpieza: si se aprueba, entra como pedido al flujo"));
  // Sin prueba, o desmentido, no hay nada que limpiar.
  if (["no-verificado", "falsa-alarma"].includes(kind) && mutates) problems.push(t`un hallazgo ${kind} no propone mutar nada`);
  const paths = [];
  for (const raw of Array.isArray(value.paths) ? value.paths : []) {
    try { paths.push(scopedRelativePath(String(raw).replaceAll("\\", "/").replace(/^\.\//, ""), "paths")); } catch (error) { problems.push(error.message); }
  }
  if (mutates && effect === "repositorio" && !paths.length) problems.push(t("un hallazgo que cambia un repositorio nombra en paths las rutas que toca"));
  // Los sitios y las API que la limpieza afecta: la verificación les hace humo (C2).
  const smoke = [];
  for (const raw of Array.isArray(value.smoke) ? value.smoke : []) {
    try { smoke.push(probeParams("http", { url: String(raw) }).url); } catch { problems.push(t`smoke es una lista de direcciones http(s): ${raw}`); }
  }
  if (smoke.length && !mutates) problems.push(t("smoke sólo va en un hallazgo que muta: es lo que se comprueba después de limpiar"));
  const missing = text(value.missing);
  if (kind === "no-verificado" && missing.length < 3) problems.push(t("un hallazgo no-verificado dice en missing qué prueba faltó"));

  // Lo que el propietario lee, en palabras de todos los días: de esto se compone el Human-Gate. Lo que encuentra una
  // inspección puede llegarle entero (T1, 21.7.0), así que allí la regla vale para todo hallazgo.
  if (mutates || kind === "mejora" || ownerReads) {
    const fragments = PLAIN_FIELDS.flatMap((field) => technicalFragments(text(value[field])).map((fragment) => ({ ...fragment, field })));
    if (fragments.length) {
      problems.push(t(p`FINDING-PLAIN-LANGUAGE: title, proof y consequence los lee el propietario y llevan términos técnicos: ${describeFragments(fragments)}; `,
        "el detalle técnico va en impact y action"));
    }
  }
  const all = ["subject", "title", "proof", "consequence", "impact", "action", "missing", "relation"].map((field) => text(value[field])).join("\n");
  if (containsSensitiveMaterial(all)) throw findingError("FINDING-SENSITIVE", t("el hallazgo lleva un secreto: nombra dónde está, nunca su valor"));

  const probes = []; const files = []; const evidence = []; const unavailable = [];
  for (const entry of Array.isArray(value.evidence) ? value.evidence : []) {
    if (entry && typeof entry === "object" && typeof entry.probe === "string") {
      const probe = await readProbe(root, entry.probe);
      if (!probe) { problems.push(t`la sonda ${entry.probe} no está registrada (nilo explore:probe)`); continue; }
      if (probe.status !== "ok") { unavailable.push(probe.id); continue; }
      if (!probes.some((known) => known.id === probe.id)) { probes.push(probe); evidence.push({ probe: probe.id, type: probe.type, output_sha256: probe.output_sha256 }); }
    } else {
      const raw = entry && typeof entry === "object" ? entry.source ?? (entry.file ? `${entry.file}:${entry.line}` : null) : entry;
      const file = await fileEvidence(root, raw, problems);
      if (file) { files.push(file); evidence.push(file); }
    }
  }
  if (machine && files.length) problems.push(t("cita un fichero del proyecto: lo que el proyecto declara o usa es suyo (belongs_to: proyecto)"));
  if (unavailable.length && !probes.length && !files.length && kind !== "no-verificado") {
    problems.push(t`${unavailable.join(", ")} no se pudo correr (unavailable): no prueba nada`);
  }
  if (FINDING_CLASSES.includes(kind)) {
    const lacking = CLASS_EVIDENCE[kind](probes, files);
    if (lacking.length) {
      problems.push(t(p`FINDING-EVIDENCE-MISSING: ${kind} exige ${lacking.join("; ")}`,
        p`${unavailable.length ? t` (${unavailable.join(", ")} quedó unavailable y no cuenta)` : ""}. Si no se puede probar, regístralo como no-verificado con missing`));
    }
  }
  // Antes de borrar, una sonda de uso de la ruta o del volumen (C1).
  if (deletes && !probes.some((probe) => probe.type === "usage")) problems.push(t("FINDING-EVIDENCE-MISSING: lo que se borra exige una sonda usage de la ruta o del volumen"));
  if (problems.length) throw findingError("FINDING-INVALID", problems.join("; "));

  const discovered = normalizeDiscovered(value.discovered, kind, problems);
  if (problems.length) throw findingError("FINDING-INVALID", problems.join("; "));
  if (machine && discovered) throw findingError("FINDING-INVALID", t("discovered es lo que el proyecto hace: no va en un hallazgo del equipo"));
  return { dimension, category, class: kind, severity, ...(machine ? { belongs_to: owner } : {}), ...(relation ? { relation } : {}), subject: text(value.subject), title: text(value.title), proof: text(value.proof),
    ...(mutates || text(value.consequence) ? { consequence: text(value.consequence) } : {}), impact: text(value.impact), action: text(value.action),
    mutates, ...(mutates ? { effect, deletes } : {}), paths: [...new Set(paths)].sort(), ...(smoke.length ? { smoke: [...new Set(smoke)] } : {}), evidence,
    ...(kind === "no-verificado" ? { missing } : {}), ...(discovered ? { discovered } : {}) };
}

/**
 * Lo que un hallazgo vigente descubrió del proyecto y el flujo debe saber (S1):
 * una validación, el comando de despliegue o las rutas de interfaz.
 */
function normalizeDiscovered(value, kind, problems) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) { problems.push(t("discovered es un objeto { validation, deploy_command, ui_paths }")); return null; }
  if (kind !== "vigente") { problems.push(t("discovered sólo va en un hallazgo vigente: lo que el proyecto hace hoy y está probado")); return null; }
  const out = {};
  for (const key of Object.keys(value)) if (!["validation", "deploy_command", "ui_paths"].includes(key)) problems.push(t`discovered.${key} no se lee`);
  if (value.validation !== undefined) {
    const validation = value.validation ?? {};
    if (!["id", "category", "command"].every((field) => text(validation[field]))) problems.push(t("discovered.validation lleva id, category y command"));
    else out.validation = { id: text(validation.id), category: text(validation.category), command: text(validation.command) };
  }
  if (value.deploy_command !== undefined) {
    if (!text(value.deploy_command)) problems.push(t("discovered.deploy_command es el comando que despliega"));
    else out.deploy_command = text(value.deploy_command);
  }
  if (value.ui_paths !== undefined) {
    if (!Array.isArray(value.ui_paths) || !value.ui_paths.length || value.ui_paths.some((entry) => !text(entry))) problems.push(t("discovered.ui_paths es una lista de patrones"));
    else out.ui_paths = [...new Set(value.ui_paths.map((entry) => text(entry).replaceAll("\\", "/")))].sort();
  }
  return Object.keys(out).length ? out : null;
}

const directory = (root) => join(harnessPaths(root).exploration, "findings");
const findingPath = (root, id) => join(directory(root), `${id}.json`);
const findingNumber = (id) => Number(String(id).slice(2));
const nextFindingId = (existing) => `H-${String(Math.max(0, ...existing.map((entry) => findingNumber(entry.id))) + 1).padStart(3, "0")}`;

/** Los hallazgos registrados, por número; con `run`, sólo los de esa corrida. */
export async function listExplorationFindings(root, { run } = {}) {
  const names = await readdir(directory(root)).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const findings = [];
  for (const name of names.filter((entry) => /^H-\d+\.json$/.test(entry))) findings.push(await readJson(join(directory(root), name)));
  return findings.filter((finding) => run === undefined || finding.run === run).sort((left, right) => findingNumber(left.id) - findingNumber(right.id));
}

export async function readExplorationFinding(root, id) {
  if (!FINDING_ID.test(String(id ?? ""))) throw findingError("FINDING-NOT-FOUND", t`${id} no es un id de hallazgo (H-001)`);
  const path = findingPath(root, id);
  if (!(await exists(path))) throw findingError("FINDING-NOT-FOUND", t`no hay hallazgo ${id}; nilo explore:findings da los que hay`);
  return readJson(path);
}

/**
 * `nilo explore:finding --from FILE`: registra un hallazgo nuevo, o con `id`
 * reescribe uno de la corrida en curso que todavía no se llevó al Human-Gate,
 * validado entero otra vez. Nilo asigna el id (`H-001`…).
 */
export async function recordExplorationFinding({ project = ".", input, id = null, agentId = null } = {}) {
  const root = await resolveProject(project);
  // Durante una pasada con modelo de la inspección (I2, 21.7.0) lo que registra un explorador es de esa pasada, y
  // se repite de un día a otro: va por su huella, como lo de la capa sin modelo, y no a la corrida de exploración.
  const inspection = id === null ? await openModelInspection(root) : null;
  if (inspection) {
    const finding = await normalizeFinding(root, input, { ownerReads: true });
    const keyed = { ...finding, source: "inspection", inspection: inspection.id, recorded_by: agentId,
      fingerprint: findingFingerprint(["explorer", finding.dimension, finding.category, finding.class, finding.subject, finding.paths]),
      detail_sha256: sha256(JSON.stringify({ title: finding.title, proof: finding.proof, evidence: finding.evidence })) };
    return upsertInspectionFinding(root, { ...keyed, risk: inspectionRisk(keyed) });
  }
  const finding = await normalizeFinding(root, input);
  return withLock(harnessPaths(root).locks, "exploration", async () => {
    const run = await currentRun(root);
    if (id !== null) {
      const previous = await readExplorationFinding(root, id);
      if (previous.gate) throw findingError("FINDING-ASKED", t`${id} ya está en el Human-Gate (${previous.gate.question_id}): su texto es lo que respondió el propietario`);
      const updated = { ...previous, ...finding, updated_at: new Date().toISOString(), ...(agentId ? { updated_by: agentId } : {}) };
      await writeJsonAtomic(findingPath(root, id), updated);
      return { status: "updated", finding: updated };
    }
    const next = nextFindingId(await listExplorationFindings(root));
    const record = { schema_version: FINDING_SCHEMA_VERSION, id: next, run: run?.id ?? null, ...finding, recorded_at: new Date().toISOString(),
      recorded_by: agentId };
    await writeJsonAtomic(findingPath(root, next), record);
    return { status: "created", finding: record };
  });
}

/**
 * Lo que se anota de un hallazgo después de registrarlo, sin tocar su prueba:
 * la initiative que llevó una mejora aprobada al flujo (`request`), la vuelta
 * atrás que dejó su limpieza (`rollback`), y lo que escriben `explore:classify`
 * y `explore:apply` (`gate`, `cleanup_unit`).
 */
export async function annotateExplorationFinding(root, id, patch) {
  return withLock(harnessPaths(root).locks, "exploration", async () => {
    const finding = await readExplorationFinding(root, id);
    const updated = { ...finding, ...patch, updated_at: new Date().toISOString() };
    await writeJsonAtomic(findingPath(root, id), updated);
    return updated;
  });
}

/**
 * Los hallazgos de la inspección (I1, 21.7.0) se repiten: la misma comprobación
 * falla cada día hasta que alguien la arregla. Su identidad es su huella
 * (`fingerprint`), no su id: lo que dice qué se comprobó, sin la salida de hoy.
 * Su `detail_sha256` es lo que vio esta vez. El ciclo:
 *
 * - `open`: falla. Otra pasada con la misma huella lo actualiza, no lo duplica.
 * - `resolved`: la comprobación volvió a pasar. Si falla otra vez, es otro.
 * - `declined`: el propietario dijo que no. No se reabre mientras su detalle
 *   no cambie; con otro detalle, es otro hallazgo y otra decisión.
 * - `deferred`: el propietario lo dejó para más adelante (NT4, 1.4.0): vive en
 *   su nota (`note`) y está decidido como uno descartado, con la misma regla.
 */
export const FINDING_STATUSES = Object.freeze(["open", "resolved", "declined", "deferred"]);

/** Los estados que el propietario ya decidió sin convertirlos en trabajo: no se reabren con el mismo detalle. */
const DECIDED = Object.freeze(["declined", "deferred"]);

export const findingFingerprint = (parts) => sha256(JSON.stringify(parts)).slice(0, 24);

/**
 * El riesgo de arreglar un hallazgo de la inspección (T1): bajo si su arreglo
 * cambia sólo el repositorio, en la rama de lo desatendido; alto si toca algo
 * vivo, producción o datos, borra, es de seguridad (rotar una credencial es del
 * propietario) o es crítico. Una sola regla para lo que encuentra la capa sin
 * modelo y para lo que registran los exploradores.
 */
export function inspectionRisk(finding) {
  if (finding.severity === "critica" || finding.category === "seguridad" || finding.deletes === true) return "high";
  // Reorganizar es una mejora que decide el propietario (C1, 22.8.0): no se arregla sola en la rama de lo desatendido.
  if (finding.dimension === "estructura") return "high";
  // La documentación humana es del propietario (P3, 1.0.23): Nilo no la reescribe sin que él lo acepte.
  if (finding.category === "documentacion-que-engana") return "high";
  if (["produccion", "datos", "vivo"].includes(finding.effect ?? finding.fix_effect)) return "high";
  return "low";
}

const KEPT_ON_UPDATE = ["id", "schema_version", "recorded_at", "recorded_by", "run", "gate", "work", "decision", "status"];

/**
 * Registra un hallazgo por su huella. `finding` ya está en su forma guardada
 * (lo compone Nilo, o `normalizeFinding` para el de un explorador) y trae
 * `fingerprint` y `detail_sha256`. Devuelve `created`, `updated`, `declined` o
 * `deferred` (el propietario ya lo descartó o lo aplazó con este mismo detalle:
 * no se registra).
 */
export async function upsertInspectionFinding(root, finding, { now = new Date() } = {}) {
  if (typeof finding?.fingerprint !== "string" || typeof finding?.detail_sha256 !== "string") {
    throw findingError("FINDING-INVALID", t("un hallazgo de la inspección lleva fingerprint y detail_sha256"));
  }
  return withLock(harnessPaths(root).locks, "exploration", async () => {
    const existing = await listExplorationFindings(root);
    const same = existing.filter((entry) => entry.fingerprint === finding.fingerprint);
    const at = now.toISOString();
    const open = same.find((entry) => entry.status === "open");
    if (open) {
      const updated = { ...finding, ...Object.fromEntries(KEPT_ON_UPDATE.filter((key) => key in open).map((key) => [key, open[key]])),
        last_seen_at: at, occurrences: (open.occurrences ?? 1) + 1, updated_at: at };
      await writeJsonAtomic(findingPath(root, open.id), updated);
      return { status: "updated", finding: updated };
    }
    const decided = same.find((entry) => DECIDED.includes(entry.status) && entry.detail_sha256 === finding.detail_sha256);
    if (decided) return { status: decided.status, finding: decided };
    const record = { schema_version: FINDING_SCHEMA_VERSION, id: nextFindingId(existing), run: null, ...finding, status: "open",
      recorded_at: at, last_seen_at: at, occurrences: 1 };
    await writeJsonAtomic(findingPath(root, record.id), record);
    return { status: "created", finding: record };
  });
}

/** El hallazgo abierto con esa huella pasa a `resolved`: su comprobación volvió a pasar. Devuelve el resuelto o null. */
export async function resolveInspectionFinding(root, fingerprint, { now = new Date(), by = null } = {}) {
  return withLock(harnessPaths(root).locks, "exploration", async () => {
    const open = (await listExplorationFindings(root)).find((entry) => entry.fingerprint === fingerprint && entry.status === "open");
    if (!open) return null;
    const resolved = { ...open, status: "resolved", resolved_at: now.toISOString(), ...(by ? { resolved_by: by } : {}), updated_at: now.toISOString() };
    await writeJsonAtomic(findingPath(root, open.id), resolved);
    return resolved;
  });
}

/** El texto de un hallazgo como parte de otra frase: sin su punto final. */
export const sentence = (value) => String(value ?? "").trim().replace(/[.\s]+$/, "");
