import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256 } from "#core/json";
import { harnessPaths, resolveProject, underRoot } from "#core/paths";
import { scmFor } from "#core/scm";
import { locale, p, t } from "#core/texts";
import { credentialExample, credentialIn, containsSensitiveMaterial, exampleWithKey } from "#core/untrusted-text";
import { ecosystemDirectories, projectStack } from "#core/project-stack";
import { minimumFreeMemory } from "#agents/admission";
import { lightCommand } from "#execution/command-kind";
import { runShell } from "#execution/deploy";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { resolveOperationCwd } from "#execution/operation-cwd";
import { UNATTENDED_ENV, assertInspectionAllowed } from "#autonomy/machine";
import { defaultProbeExecutor, listProbes, runProbe } from "#knowledge/probes";
import { findingFingerprint, inspectionRisk, listExplorationFindings, resolveInspectionFinding, upsertInspectionFinding } from "#knowledge/findings-ledger";
import { nextInspectionId, writeInspection } from "#knowledge/inspection-runs";
import { fileWeight, unitHistoryWeight } from "#execution/file-weight";
import { excludedFromStructure, readStructureSettings } from "#quality/structure";
import { ARCHITECTURES, ecosystemApps, listArchitectureContracts } from "#quality/architecture";
import { declaredDocuments, documentContradictions } from "#quality/architecture-detection";
export { inspectionRisk };

/**
 * La inspección del proyecto (I1, 21.7.0): la revisión recurrente que la
 * exploración de 18.0.0 no es. La exploración es una auditoría completa al
 * planificar, toda con modelo; repetirla cada día volvería a pagar el proyecto
 * entero. La inspección empieza por lo que responde gratis una orden del
 * proyecto, y sólo lo que cambió o falló pasa después a los exploradores (I2).
 *
 * `nilo inspect` es la capa sin modelo. Corre:
 *
 * - lo que el proyecto ya declara: sus validaciones (`quality.validations`, las
 *   que corren las auditorías de bloque), en su `cwd`;
 * - las comprobaciones genéricas del ecosistema detectado, si el proyecto no
 *   declara una de la misma clase: compilación, pruebas y auditoría de
 *   dependencias (npm, Go, Cargo, Python);
 * - el detector de material sensible sobre lo versionado;
 * - la salud local de sus servicios: las sondas http que la exploración ya
 *   registró contra esta máquina, otra vez;
 * - los archivos que acumulan (C1, 22.8.0), del historial de commits por unit.
 *
 * Cada orden tiene su límite de tiempo. Cada resultado va al registro de
 * hallazgos por su huella: lo que falla abre o actualiza su hallazgo, lo que
 * vuelve a pasar lo resuelve. Las órdenes de aceptación de cada unit no se
 * repiten: miden la entrega de esa unit, no la salud del proyecto, y lo que el
 * proyecto quiere comprobar siempre lo declara como validación.
 */

export const CHECK_TIMEOUT_MS = 10 * 60_000;
const SECRET_SCAN_MAX_BYTES = 512 * 1024;
const LOCAL_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;

/** Cómo se lee cada clase de comprobación: lo que va al propietario en palabras de todos los días. */
const KINDS = Object.freeze({
  build: { title: t("La compilación del proyecto falla"), impact: t("lo que se entregue no se puede construir"), severity: "alta", dimension: "pruebas" },
  pruebas: { title: t("Las pruebas del proyecto fallan"), impact: t("un cambio puede romper algo sin que nadie lo vea"), severity: "media", dimension: "pruebas" },
  contrato: { title: t("Dos partes del proyecto ya no se entienden"), impact: t("lo que una envía no es lo que la otra acepta"), severity: "alta", dimension: "pruebas" },
  calidad: { title: t("Una revisión automática del código falla"), impact: t("el código no cumple las reglas que el proyecto se puso"), severity: "baja", dimension: "practicas" },
  dependencias: { title: t("Hay dependencias con fallos de seguridad conocidos"), impact: t("una librería del proyecto tiene un fallo publicado"),
    severity: "alta", dimension: "seguridad", category: "seguridad" },
  validacion: { title: t("Una comprobación del proyecto falla"), impact: t("lo que el proyecto declaró que debe cumplirse no se cumple"), severity: "media", dimension: "pruebas" },
  secreto: { title: t("Hay una clave o contraseña guardada en el repositorio"), impact: t("quien lea el repositorio puede usar esa credencial"),
    severity: "critica", dimension: "seguridad", category: "seguridad" },
  salud: { title: t("Un servicio de esta máquina no responde bien"), impact: t("lo que depende de ese servicio puede estar caído"), severity: "alta", dimension: "operacion" },
});
const KIND_OF_CATEGORY = Object.freeze({ build: "build", unit: "pruebas", integration: "pruebas", contrato: "contrato", e2e: "pruebas", coverage: "pruebas",
  lint: "calidad", typecheck: "calidad", a11y: "calidad", visual: "calidad", security: "dependencias" });

// El stack del proyecto lo publica la ficha del proyecto en el hub (H2, 22.0.0); su dueño es `#core/project-stack`.
export { projectStack };

const inside = (directory, path) => (directory === "." ? path : `${directory}/${path}`);

/** Las comprobaciones genéricas de un ecosistema en un directorio: sólo lo que su manifiesto dice que existe. */
async function genericChecks(root, { ecosystem, directory, files }) {
  const has = (path) => files.includes(inside(directory, path));
  const checks = [];
  const add = (kind, label, command) => checks.push({ id: `${ecosystem}:${label}${directory === "." ? "" : `@${directory}`}`, kind, command, cwd: directory, source: "ecosistema" });
  if (ecosystem === "npm") {
    const manifest = await readJson(underRoot(root, inside(directory, "package.json"))).catch(() => null);
    const scripts = manifest?.scripts ?? {};
    if (typeof scripts.build === "string") add("build", "build", "npm run build");
    if (typeof scripts.test === "string" && !/no test specified/.test(scripts.test)) add("pruebas", "test", "npm test");
    if (has("package-lock.json")) add("dependencias", "audit", "npm audit --audit-level=high --omit=dev");
  } else if (ecosystem === "go") {
    add("build", "build", "go build ./...");
    add("pruebas", "test", "go test ./...");
  } else if (ecosystem === "cargo") {
    add("build", "build", "cargo build");
    add("pruebas", "test", "cargo test");
  } else if (ecosystem === "python" && files.some((path) => /(^|\/)tests?\//.test(path) && path.startsWith(directory === "." ? "" : `${directory}/`))) {
    add("pruebas", "test", "python -m pytest -q");
  }
  return checks;
}

/**
 * Las comprobaciones del proyecto: sus validaciones declaradas y, de cada
 * ecosistema, las genéricas de una clase que no declara. Nilo no inventa más
 * órdenes que éstas.
 */
export async function projectChecks(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const declared = config?.quality?.validations ?? [];
  const graph = declared.length ? await buildWorkspaceGraph(root) : null;
  const checks = [];
  for (const entry of declared) {
    if (["harness", "orchestration", "auditor_analysis", "developer", "debugger", "container"].includes(entry.category)) continue;
    const cwd = await resolveOperationCwd(root, graph, { id: t`validación ${entry.id}`, scope: entry.scope ?? ".", cwd: entry.cwd, command: entry.command }).catch(() => ".");
    checks.push({ id: `validacion:${entry.id}`, kind: KIND_OF_CATEGORY[entry.category] ?? "validacion", command: entry.command, cwd, source: "declarada" });
  }
  const declaredKinds = new Set(checks.map((check) => check.kind));
  for (const ecosystem of ecosystemDirectories(root)) {
    for (const check of await genericChecks(root, ecosystem)) if (!declaredKinds.has(check.kind)) checks.push(check);
  }
  return checks;
}

const lastLines = (output, count = 3) => String(output ?? "").trim().split(/\r?\n/).slice(-count).join(" | ").slice(0, 400);

/** El hallazgo de una comprobación que falla, en la forma del registro. */
function checkFinding(check, result, inspectionId) {
  const kind = KINDS[check.kind];
  const detail = { command: check.command, cwd: check.cwd, exit_code: result.exit_code };
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["check", check.id, check.command, check.cwd]),
    detail_sha256: sha256(JSON.stringify(detail)), dimension: kind.dimension, category: kind.category ?? null, class: "fallo", severity: kind.severity,
    subject: check.id, title: kind.title, proof: t`Falló en la revisión automática de hoy y ${kind.impact}`,
    impact: t`${check.command} (en ${check.cwd}) salió con ${result.exit_code}: ${lastLines(result.output) || t("sin salida")}`,
    action: t`Diagnosticar por qué ${check.command} falla y arreglarlo en el repositorio`, mutates: false, paths: [],
    evidence: [{ check: check.id, command: check.command, cwd: check.cwd, exit_code: result.exit_code, output_sha256: sha256(String(result.output ?? "")) }],
    fix_effect: "repositorio", recorded_by: "nilo" };
}

/** Lo versionado que lleva material sensible: el fichero y su primera línea, nunca su valor. */
async function sensitiveTracked(root) {
  let tracked = [];
  try { tracked = await scmFor(root).trackedPaths(); } catch { return { scanned: 0, found: [] }; }
  const found = [];
  let scanned = 0;
  for (const path of tracked) {
    if (!credentialExample(path) && credentialIn(root, path)) { found.push({ path, line: 1, sha256: null, credential_file: true }); continue; }
    const absolute = join(root, path);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile() || info.size > SECRET_SCAN_MAX_BYTES) continue;
    const bytes = await readFile(absolute);
    if (bytes.includes(0)) continue;
    scanned += 1;
    const text = bytes.toString("utf8");
    // Un ejemplo de configuración se lee como lo lee quien decide si se guarda (AM2, 1.8.2): sus valores de relleno no son claves.
    const sensitive = (part) => (credentialExample(path) ? exampleWithKey(path, part) !== null : containsSensitiveMaterial(part));
    if (!sensitive(text)) continue;
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => sensitive(line));
    found.push({ path, line: index >= 0 ? index + 1 : 1, sha256: sha256(bytes), credential_file: false });
  }
  return { scanned, found };
}

function secretFinding(entry, inspectionId) {
  const kind = KINDS.secreto;
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["secret", entry.path]),
    detail_sha256: sha256(JSON.stringify({ path: entry.path, sha256: entry.sha256, line: entry.line })), dimension: kind.dimension, category: kind.category,
    class: "fallo", severity: kind.severity, subject: entry.path, title: kind.title,
    proof: entry.credential_file ? t("Un fichero de credenciales está guardado junto al código") : t("Un fichero guardado junto al código lleva una credencial escrita"),
    impact: `${entry.path}:${entry.line} ${entry.credential_file ? t("es un fichero de credenciales versionado") : t("lleva material sensible (no se copia aquí)")}`,
    action: t`Sacar la credencial de ${entry.path}, rotarla y dejarla en el entorno, fuera del repositorio`, mutates: false, paths: [entry.path],
    evidence: [{ file: entry.path, line: entry.line, sha256: entry.sha256 }], fix_effect: "repositorio", recorded_by: "nilo" };
}

/** Las sondas http contra esta máquina que la exploración ya registró: la última de cada dirección. */
async function localHealthUrls(root) {
  const urls = new Map();
  for (const probe of await listProbes(root)) {
    if (probe.type === "http" && probe.host === "local" && LOCAL_URL.test(probe.params?.url ?? "")) urls.set(probe.params.url, probe);
  }
  return [...urls.keys()].sort();
}

function healthFinding(url, probe, inspectionId) {
  const kind = KINDS.salud;
  const observed = probe.status === "ok" ? t`respondió ${probe.summary?.status}` : t`no respondió (${probe.reason})`;
  const plain = probe.status === "ok" ? t`respondió con un error (${probe.summary?.status})` : t("no respondió");
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["health", url]),
    detail_sha256: sha256(JSON.stringify({ url, status: probe.status === "ok" ? probe.summary?.status : "unavailable" })), dimension: kind.dimension,
    category: null, class: "fallo", severity: kind.severity, subject: url, title: kind.title, proof: t`La dirección ${url} ${plain} en la revisión de hoy`,
    impact: t`sonda ${probe.id}: ${observed}`, action: t`Ver por qué el servicio de ${url} no responde y levantarlo`, mutates: false, paths: [],
    evidence: [{ probe: probe.id, type: "http", output_sha256: probe.output_sha256 }], fix_effect: "vivo", recorded_by: "nilo" };
}

const healthy = (probe) => probe.status === "ok" && Number(probe.summary?.status) > 0 && Number(probe.summary?.status) < 500;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Lo que un archivo acumula desde su última reorganización: la serie desde el
 * último punto en que bajó de líneas, sin la unit que lo bajó. Un archivo que se
 * partió deja de acumular, aunque las tareas de antes sigan dentro de la ventana.
 */
function accumulation(entry) {
  const { series } = entry;
  let reduced = -1;
  for (let index = 1; index < series.length; index += 1) {
    if (Number.isInteger(series[index].lines) && Number.isInteger(series[index - 1].lines) && series[index].lines < series[index - 1].lines) reduced = index;
  }
  const since = reduced >= 0 ? series[reduced].at : null;
  const points = series.slice(reduced + 1);
  return { units: [...new Set(points.map((point) => point.unit))].sort(), points,
    grewHeavy: entry.grew_heavy.filter((growth) => !since || String(growth.at) > String(since)) };
}

/**
 * Los archivos que acumulan (C1, 22.8.0), sin modelo, del historial de commits
 * por unit (`unitHistoryWeight`): los que tocaron `hotspot_units` units en la
 * ventana, y los que pasan de `max_file_lines` y alguna entrega de la ventana
 * hizo crecer (T1). Lo que el proyecto ignora, excluye o ya no existe no cuenta.
 */
export async function structureHotspots(root, { now = new Date() } = {}) {
  const settings = await readStructureSettings(root);
  const since = new Date(now.getTime() - settings.hotspot_window_days * DAY_MS).toISOString();
  const history = (await unitHistoryWeight(root, { since })).filter((entry) => !excludedFromStructure(entry.path, settings));
  const lines = new Map(fileWeight(root, history.map((entry) => entry.path)).map((file) => [file.path, file.lines]));
  const hotspots = [];
  for (const entry of history) {
    if (!lines.has(entry.path)) continue;
    const current = lines.get(entry.path);
    const { units, points, grewHeavy } = accumulation(entry);
    const hot = units.length >= settings.hotspot_units;
    const heavy = current > settings.max_file_lines && grewHeavy.length > 0;
    if (hot || heavy) hotspots.push({ path: entry.path, lines: current, units, series: points.map((point) => point.lines), hot, heavy, settings });
  }
  return hotspots;
}

const count = (value) => value.toLocaleString(locale() === "es" ? "es-ES" : locale());

/** El hallazgo de un archivo que acumula, en palabras del propietario: qué le pasa y qué cuesta. */
function structureFinding(hotspot, inspectionId) {
  const { path, lines, units, series, hot, settings } = hotspot;
  const touched = units.length === 1 ? t("lo ha tocado 1 tarea") : t`lo han tocado ${units.length} tareas`;
  const consequence = hot ? t("cada cambio en él tarda más y no se puede trabajar en paralelo") : t("cada cambio en él tarda más y cuesta más revisarlo");
  const trail = series.filter(Number.isInteger).map(count).join(" → ");
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["structure", path]),
    detail_sha256: sha256(JSON.stringify({ path, lines, units })), dimension: "estructura", category: null, class: "mejora", severity: "media",
    subject: path, title: hot ? t("Un archivo acumula los cambios de muchas tareas") : t("Un archivo grande sigue creciendo"),
    proof: t`${path} ${touched} y tiene ${count(lines)} líneas: ${consequence}`,
    impact: t(p`${trail ? t`${trail} líneas` : t`${count(lines)} líneas`} en ${units.length} unit(s) (${units.join(", ")}); umbral del proyecto ${count(settings.max_file_lines)} líneas`,
      p` y ${settings.hotspot_units} units en ${settings.hotspot_window_days} días`),
    action: t`Reorganizar ${path} en una initiative de reorganización, con units de refactor que conservan el comportamiento, antes de sumarle trabajo nuevo`,
    mutates: false, paths: [path], evidence: [{ file: path, lines, units }], fix_effect: "repositorio", recorded_by: "nilo" };
}

/**
 * Los documentos que contradicen el contrato de arquitectura de su app (P3,
 * 1.0.23): de cada app con contrato, lo que declaran sus documentos (P1) contra
 * lo elegido. Nilo no edita ninguno: el contrato manda, y el documento lo
 * corrige una unit si el propietario lo acepta.
 */
async function outdatedDocuments(root) {
  const apps = ecosystemApps(root);
  const outdated = [];
  for (const contract of await listArchitectureContracts(root)) {
    const app = apps.find((entry) => entry.directory === contract.app);
    if (!app) continue;
    for (const document of declaredDocuments(root, app)) {
      const contradictions = documentContradictions(contract, document);
      if (contradictions.length) outdated.push({ contract, document, contradictions });
    }
  }
  return outdated;
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** El hallazgo de un documento desfasado, en palabras del propietario; el detalle técnico, en impact. */
async function documentFinding({ contract, document, contradictions }, root, inspectionId) {
  const title = ARCHITECTURES[contract.architecture]?.title ?? contract.architecture;
  const named = contradictions.find((entry) => entry.kind === "arquitectura");
  const places = contradictions.filter((entry) => entry.kind === "ubicacion");
  const says = named ? t`dice que el código sigue ${named.architectures.map((id) => ARCHITECTURES[id].title).join(t(" y "))}, y la organización elegida para su app es ${title}` : "";
  const where = places.length ? t`describe ${plural(places.length, t("sitio"), t("sitios"))} para el código que ${named ? t("esa organización") : t`la organización elegida para su app (${title})`} no tiene` : "";
  const bytes = await readFile(join(root, document.path));
  const lineOf = (evidence) => Number(evidence.slice(evidence.lastIndexOf(":") + 1));
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["architecture-document", contract.app, document.path]),
    detail_sha256: sha256(JSON.stringify({ architecture: contract.architecture, version: contract.version, contradictions })),
    dimension: "practicas", category: "documentacion-que-engana", class: "mejora", severity: "media", subject: document.path,
    title: t("Un documento del proyecto contradice la organización del código elegida"),
    proof: t`Un documento del proyecto ${[says, where].filter(Boolean).join(t("; además "))}`,
    impact: [...(named ? [t`${named.evidence} dice ${named.architectures.map((id) => ARCHITECTURES[id].title).join(", ")}; el contrato de ${contract.app} (versión ${contract.version ?? 1}) dice ${title}`] : []),
      ...places.map((entry) => t`${entry.evidence} describe ${entry.path}, que no está en el placement del contrato`)].join("; "),
    action: t`Corregir ${document.path} para que describa ${title} como dice el contrato de ${contract.app}: lo corrige una unit de documentación; Nilo no lo reescribe por su cuenta`,
    mutates: false, paths: [document.path],
    evidence: [...new Set(contradictions.map((entry) => lineOf(entry.evidence)))].map((line) => ({ file: document.path, line, sha256: sha256(bytes) })),
    fix_effect: "repositorio", recorded_by: "nilo" };
}

/**
 * `nilo inspect`: la capa sin modelo. A mano la corre el propietario cuando
 * quiera; en una sesión desatendida se niega con la inspección del proyecto
 * apagada (E1), antes de correr nada ni dejar hallazgos.
 */
export async function runInspection({ project = ".", env = process.env, now = () => new Date(), run = runShell, probeExecutor = defaultProbeExecutor,
  timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const root = await resolveProject(project);
  await assertInspectionAllowed(root, env, "nilo inspect");
  const startedAt = now();
  const head = await (async () => { try { return await scmFor(root).headId(); } catch { return null; } })();
  const inspection = await writeInspection(root, { build: (runs) => ({ id: nextInspectionId(runs), layer: "checks", started_at: startedAt.toISOString(), head,
    unattended: env?.[UNATTENDED_ENV] ?? null, finished_at: null }) });
  const results = [];
  const record = async (entry, finding, passed) => {
    if (passed) {
      const resolved = await resolveInspectionFinding(root, finding.fingerprint, { now: now(), by: inspection.id });
      results.push({ ...entry, status: "pass", ...(resolved ? { resolved: resolved.id } : {}) });
    } else {
      const upserted = await upsertInspectionFinding(root, { ...finding, risk: inspectionRisk(finding) }, { now: now() });
      results.push({ ...entry, status: "fail", finding: upserted.finding.id, finding_status: upserted.status });
    }
  };
  for (const check of await projectChecks(root)) {
    const cwd = underRoot(root, check.cwd);
    const heavy = await lightCommand(check.command.trim().split(/\s+/), cwd) ? {} : { heavy: { root, minimum: await minimumFreeMemory(root) } };
    const result = await run(check.command, { cwd, timeoutMs, ...heavy });
    await record({ check: check.id, kind: check.kind, command: check.command, cwd: check.cwd, exit_code: result.exit_code }, checkFinding(check, result, inspection.id), result.exit_code === 0);
  }
  // Lo versionado: cada fichero sensible es un hallazgo; uno abierto que ya no lo lleva queda resuelto.
  const secrets = await sensitiveTracked(root);
  const seen = new Set();
  for (const entry of secrets.found) {
    const finding = secretFinding(entry, inspection.id);
    seen.add(finding.fingerprint);
    await record({ check: `secretos:${entry.path}`, kind: "secreto" }, finding, false);
  }
  for (const open of (await listExplorationFindings(root)).filter((finding) => finding.status === "open" && finding.source === "inspection" && finding.subject && finding.evidence?.some((evidence) => evidence.file) && finding.category === "seguridad")) {
    if (!seen.has(open.fingerprint)) await record({ check: `secretos:${open.subject}`, kind: "secreto" }, open, true);
  }
  // Los archivos que acumulan (C1, 22.8.0): uno abierto que ya no acumula queda resuelto.
  const flagged = new Set();
  for (const hotspot of await structureHotspots(root, { now: now() })) {
    const finding = structureFinding(hotspot, inspection.id);
    flagged.add(finding.fingerprint);
    await record({ check: `estructura:${hotspot.path}`, kind: "estructura" }, finding, false);
  }
  for (const open of (await listExplorationFindings(root)).filter((finding) => finding.status === "open" && finding.source === "inspection" && finding.dimension === "estructura")) {
    if (!flagged.has(open.fingerprint)) await record({ check: `estructura:${open.subject}`, kind: "estructura" }, open, true);
  }
  // Los documentos que contradicen el contrato de arquitectura (P3, 1.0.23): uno abierto que ya no lo contradice queda resuelto.
  const outdated = new Set();
  for (const entry of await outdatedDocuments(root)) {
    const finding = await documentFinding(entry, root, inspection.id);
    outdated.add(finding.fingerprint);
    await record({ check: `documentacion:${entry.contract.app}:${entry.document.path}`, kind: "documentacion" }, finding, false);
  }
  for (const open of (await listExplorationFindings(root)).filter((finding) => finding.status === "open" && finding.source === "inspection"
    && finding.recorded_by === "nilo" && finding.category === "documentacion-que-engana")) {
    if (!outdated.has(open.fingerprint)) await record({ check: `documentacion:${open.subject}`, kind: "documentacion" }, open, true);
  }
  for (const url of await localHealthUrls(root)) {
    const probe = await runProbe({ project: root, type: "http", params: { url }, executor: probeExecutor });
    await record({ check: `salud:${url}`, kind: "salud", probe: probe.id }, healthFinding(url, probe, inspection.id), healthy(probe));
  }
  const failed = results.filter((entry) => entry.status === "fail");
  const finished = await writeInspection(root, { id: inspection.id, patch: { finished_at: now().toISOString(), results, scanned_files: secrets.scanned,
    flagged: [...new Set(failed.map((entry) => entry.finding))].sort() } });
  return { inspection: finished.id, head, checks: results.length, failed: failed.length, results, flagged: finished.flagged,
    then: failed.length ? t("lo que falló queda en el registro de hallazgos (nilo explore:findings)") : t("la capa sin modelo salió limpia") };
}
