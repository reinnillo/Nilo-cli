import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, underRoot } from "#core/paths";
import { withLock } from "#core/lock";
import { scmFor } from "#core/scm";
import { CREDENTIAL_NAMES, containsSensitiveMaterial } from "#core/untrusted-text";
import { projectTree } from "#core/project-boundary";
import { runShell } from "#execution/deploy";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { resolveOperationCwd } from "#execution/operation-cwd";
import { UNATTENDED_ENV, assertInspectionAllowed } from "#autonomy/machine";
import { defaultProbeExecutor, listProbes, runProbe } from "#knowledge/probes";
import { findingFingerprint, listExplorationFindings, resolveInspectionFinding, upsertInspectionFinding } from "#knowledge/findings-ledger";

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
 *   registró contra esta máquina, otra vez.
 *
 * Cada orden tiene su límite de tiempo. Cada resultado va al registro de
 * hallazgos por su huella: lo que falla abre o actualiza su hallazgo, lo que
 * vuelve a pasar lo resuelve. Las órdenes de aceptación de cada unit no se
 * repiten: miden la entrega de esa unit, no la salud del proyecto, y lo que el
 * proyecto quiere comprobar siempre lo declara como validación.
 */

export const INSPECTIONS_FILE = "inspections.json";
export const CHECK_TIMEOUT_MS = 10 * 60_000;
const SECRET_SCAN_MAX_BYTES = 512 * 1024;
const LOCAL_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;
const EXAMPLE_FILE = /\.(?:example|sample|template|dist)$/i;

/** Cómo se lee cada clase de comprobación: lo que va al propietario en palabras de todos los días. */
const KINDS = Object.freeze({
  build: { title: "La compilación del proyecto falla", impact: "lo que se entregue no se puede construir", severity: "alta", dimension: "pruebas" },
  pruebas: { title: "Las pruebas del proyecto fallan", impact: "un cambio puede romper algo sin que nadie lo vea", severity: "media", dimension: "pruebas" },
  calidad: { title: "Una revisión automática del código falla", impact: "el código no cumple las reglas que el proyecto se puso", severity: "baja", dimension: "practicas" },
  dependencias: { title: "Hay dependencias con fallos de seguridad conocidos", impact: "una librería del proyecto tiene un fallo publicado",
    severity: "alta", dimension: "seguridad", category: "seguridad" },
  validacion: { title: "Una comprobación del proyecto falla", impact: "lo que el proyecto declaró que debe cumplirse no se cumple", severity: "media", dimension: "pruebas" },
  secreto: { title: "Hay una clave o contraseña guardada en el repositorio", impact: "quien lea el repositorio puede usar esa credencial",
    severity: "critica", dimension: "seguridad", category: "seguridad" },
  salud: { title: "Un servicio de esta máquina no responde bien", impact: "lo que depende de ese servicio puede estar caído", severity: "alta", dimension: "operacion" },
});
const KIND_OF_CATEGORY = Object.freeze({ build: "build", unit: "pruebas", integration: "pruebas", e2e: "pruebas", coverage: "pruebas",
  lint: "calidad", typecheck: "calidad", a11y: "calidad", visual: "calidad", security: "dependencias" });

/**
 * El riesgo de arreglar un hallazgo de la inspección (T1): bajo si su arreglo
 * cambia sólo el repositorio, en la rama de lo desatendido; alto si toca algo
 * vivo, producción o datos, borra, es de seguridad (rotar una credencial es del
 * propietario) o es crítico. Una sola regla para lo que encuentra la capa sin
 * modelo y para lo que registran los exploradores.
 */
export function inspectionRisk(finding) {
  if (finding.severity === "critica" || finding.category === "seguridad" || finding.deletes === true) return "high";
  if (["produccion", "datos", "vivo"].includes(finding.effect ?? finding.fix_effect)) return "high";
  return "low";
}

const inspectionsPath = (root) => join(harnessPaths(root).exploration, INSPECTIONS_FILE);

export async function readInspections(root) {
  const path = inspectionsPath(root);
  return (await exists(path)) ? (await readJson(path)).runs ?? [] : [];
}

/** Añade una pasada (`build(runs)`) o cambia la `id` con `patch`, bajo el lock de las inspecciones. */
export async function writeInspection(root, { build = null, id = null, patch = null }) {
  return withLock(harnessPaths(root).locks, "inspections", async () => {
    const runs = await readInspections(root);
    let run;
    if (build) { run = build(runs); runs.push(run); } else {
      const index = runs.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error(`INSPECT-RUN-UNKNOWN: no hay pasada de inspección ${id}`);
      run = runs[index] = { ...runs[index], ...(typeof patch === "function" ? patch(runs[index]) : patch) };
    }
    await writeJsonAtomic(inspectionsPath(root), { schema_version: "1.0.0", runs });
    return run;
  });
}

export const nextInspectionId = (runs) => `I-${String(runs.length + 1).padStart(3, "0")}`;

/** Los directorios más altos con el manifiesto de cada ecosistema: uno de un espacio de trabajo cubre a los de dentro. */
function ecosystemDirectories(root) {
  const manifests = { npm: "package.json", go: "go.mod", cargo: "Cargo.toml", python: "pyproject.toml" };
  const files = projectTree(root).files;
  const found = [];
  for (const [ecosystem, manifest] of Object.entries(manifests)) {
    const directories = files.filter((path) => basename(path) === manifest).map((path) => path.slice(0, -manifest.length).replace(/\/$/, "") || ".")
      .sort((left, right) => left.length - right.length);
    const top = [];
    for (const directory of directories) if (!top.some((parent) => parent === "." || directory.startsWith(`${parent}/`))) top.push(directory);
    for (const directory of top) found.push({ ecosystem, directory, files: files.filter((path) => directory === "." || path.startsWith(`${directory}/`)) });
  }
  return found;
}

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
    if (["harness", "orchestration", "auditor_analysis", "developer", "debugger"].includes(entry.category)) continue;
    const cwd = await resolveOperationCwd(root, graph, { id: `validación ${entry.id}`, scope: entry.scope ?? ".", cwd: entry.cwd, command: entry.command }).catch(() => ".");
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
    subject: check.id, title: kind.title, proof: `Falló en la revisión automática de hoy y ${kind.impact}`,
    impact: `${check.command} (en ${check.cwd}) salió con ${result.exit_code}: ${lastLines(result.output) || "sin salida"}`,
    action: `Diagnosticar por qué ${check.command} falla y arreglarlo en el repositorio`, mutates: false, paths: [],
    evidence: [{ check: check.id, command: check.command, cwd: check.cwd, exit_code: result.exit_code, output_sha256: sha256(String(result.output ?? "")) }],
    fix_effect: "repositorio", recorded_by: "nilo" };
}

/** Lo versionado que lleva material sensible: el fichero y su primera línea, nunca su valor. */
async function sensitiveTracked(root) {
  let tracked = [];
  try { tracked = scmFor(root).trackedPaths(); } catch { return { scanned: 0, found: [] }; }
  const found = [];
  let scanned = 0;
  for (const path of tracked) {
    const name = basename(path);
    if (CREDENTIAL_NAMES.test(name) && !EXAMPLE_FILE.test(name)) { found.push({ path, line: 1, sha256: null, credential_file: true }); continue; }
    const absolute = join(root, path);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile() || info.size > SECRET_SCAN_MAX_BYTES) continue;
    const bytes = await readFile(absolute);
    if (bytes.includes(0)) continue;
    scanned += 1;
    const text = bytes.toString("utf8");
    if (!containsSensitiveMaterial(text)) continue;
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => containsSensitiveMaterial(line));
    found.push({ path, line: index >= 0 ? index + 1 : 1, sha256: sha256(bytes), credential_file: false });
  }
  return { scanned, found };
}

function secretFinding(entry, inspectionId) {
  const kind = KINDS.secreto;
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["secret", entry.path]),
    detail_sha256: sha256(JSON.stringify({ path: entry.path, sha256: entry.sha256, line: entry.line })), dimension: kind.dimension, category: kind.category,
    class: "fallo", severity: kind.severity, subject: entry.path, title: kind.title,
    proof: entry.credential_file ? "Un fichero de credenciales está guardado junto al código" : "Un fichero guardado junto al código lleva una credencial escrita",
    impact: `${entry.path}:${entry.line} ${entry.credential_file ? "es un fichero de credenciales versionado" : "lleva material sensible (no se copia aquí)"}`,
    action: `Sacar la credencial de ${entry.path}, rotarla y dejarla en el entorno, fuera del repositorio`, mutates: false, paths: [entry.path],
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
  const observed = probe.status === "ok" ? `respondió ${probe.summary?.status}` : `no respondió (${probe.reason})`;
  return { source: "inspection", inspection: inspectionId, fingerprint: findingFingerprint(["health", url]),
    detail_sha256: sha256(JSON.stringify({ url, status: probe.status === "ok" ? probe.summary?.status : "unavailable" })), dimension: kind.dimension,
    category: null, class: "fallo", severity: kind.severity, subject: url, title: kind.title, proof: `La dirección ${url} ${observed} en la revisión de hoy`,
    impact: `sonda ${probe.id}: ${observed}`, action: `Ver por qué el servicio de ${url} no responde y levantarlo`, mutates: false, paths: [],
    evidence: [{ probe: probe.id, type: "http", output_sha256: probe.output_sha256 }], fix_effect: "vivo", recorded_by: "nilo" };
}

const healthy = (probe) => probe.status === "ok" && Number(probe.summary?.status) > 0 && Number(probe.summary?.status) < 500;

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
  const head = (() => { try { return scmFor(root).headId(); } catch { return null; } })();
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
    const result = await run(check.command, { cwd: underRoot(root, check.cwd), timeoutMs });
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
  for (const url of await localHealthUrls(root)) {
    const probe = await runProbe({ project: root, type: "http", params: { url }, executor: probeExecutor });
    await record({ check: `salud:${url}`, kind: "salud", probe: probe.id }, healthFinding(url, probe, inspection.id), healthy(probe));
  }
  const failed = results.filter((entry) => entry.status === "fail");
  const finished = await writeInspection(root, { id: inspection.id, patch: { finished_at: now().toISOString(), results, scanned_files: secrets.scanned,
    flagged: [...new Set(failed.map((entry) => entry.finding))].sort() } });
  return { inspection: finished.id, head, checks: results.length, failed: failed.length, results, flagged: finished.flagged,
    then: failed.length ? "lo que falló queda en el registro de hallazgos (nilo explore:findings)" : "la capa sin modelo salió limpia" };
}
