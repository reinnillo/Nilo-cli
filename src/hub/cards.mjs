import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, containingProject } from "#core/paths";
import { readMachine, sameRoot } from "#autonomy/machine";
import { machineIdentity, projectIdentity } from "#autonomy/identity";
import { wakeRuns } from "#autonomy/wake-records";
import { t } from "#core/texts";
import { listProbes } from "#knowledge/probes";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { projectStack } from "#knowledge/inspection";
import { initiativeTrees } from "#work/work-plan";
import { hubPaths, hubProjects, projectOwner, readHubFile, writeHubFile } from "#hub/hub";

/**
 * Las fichas del hub (H2, 22.0.0): lo que cada máquina y cada proyecto dicen de
 * sí mismos a las demás, generado del estado de Nilo y sin modelo. Se publican
 * en cada `hub:sync` y en cada `wake` con la autonomía activa.
 *
 * - La de la máquina: qué es, sus proyectos, sus cuentas por nombre (nunca un
 *   token), su último despertar y su inventario local (las sondas que corrió en
 *   ella misma, ya redactadas).
 * - La del proyecto: su propósito, su stack, los contratos que expone, sus
 *   initiatives con prioridad y sus hallazgos abiertos de severidad alta.
 *
 * Una ficha refleja el estado de ahora: se reescribe entera. El último despertar
 * va a la hora (`last_wake_at`), así una máquina despierta deja como mucho un
 * commit por hora en el hub y no uno por tick.
 */

const PURPOSE_MAX = 300;
const HIGH_SEVERITIES = new Set(["critica", "alta"]);

const toHour = (iso) => (iso ? `${iso.slice(0, 13)}:00:00Z` : null);

/** El propósito del proyecto: el primer párrafo de su README que no es un título, acotado. */
async function projectPurpose(root) {
  for (const name of ["README.md", "readme.md", "README"]) {
    const path = join(root, name);
    if (!(await exists(path))) continue;
    const paragraph = (await readFile(path, "utf8")).split(/\r?\n\s*\r?\n/).map((block) => block.trim())
      .find((block) => block && !block.startsWith("#") && !block.startsWith("<") && !block.startsWith("!["));
    if (paragraph) return paragraph.replace(/\s+/g, " ").slice(0, PURPOSE_MAX);
  }
  return null;
}

/** Los contratos que el proyecto ya publicó en el hub (H3): id, revisión y huella. */
export async function exposedContracts(env, projectId) {
  const directory = join(hubPaths(env).clone, "projects", projectId, "contracts");
  if (!(await exists(directory))) return [];
  const contracts = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
    const contract = await readHubFile(env, `projects/${projectId}/contracts/${name}`).catch(() => null);
    if (contract?.id) contracts.push({ id: contract.id, revision: contract.revision, contract_sha256: contract.contract_sha256, published_at: contract.published_at });
  }
  return contracts;
}

/** Las initiatives vivas del proyecto, con su prioridad y su estado. */
async function liveInitiatives(root) {
  const { trees } = await initiativeTrees(root);
  return trees.filter((tree) => tree.status !== "DONE").map((tree) => Object.fromEntries(Object.entries({
    id: tree.id, title: tree.title ?? null, purpose: tree.purpose ?? null, priority: tree.priority ?? null, status: tree.status ?? null,
  }).filter(([, value]) => value !== null)));
}

/** La ficha de un proyecto, del estado de Nilo. */
export async function projectCard(root, { env = process.env, machineId, now = new Date() } = {}) {
  const identity = await projectIdentity(root);
  const findings = (await listExplorationFindings(root)).filter((finding) => finding.status === "open" && HIGH_SEVERITIES.has(finding.severity))
    .map((finding) => ({ id: finding.id, severity: finding.severity, title: finding.title ?? finding.subject ?? null }));
  return { schema_version: "1.0.0", project_id: identity.project_id, name: identity.name, machine: machineId, purpose: await projectPurpose(root),
    stack: projectStack(root), exposes: await exposedContracts(env, identity.project_id), initiatives: await liveInitiatives(root), findings,
    updated_at: toHour(now.toISOString()) };
}

/** El inventario local: la última sonda ok de cada tipo que la máquina corrió sobre sí misma. */
async function localInventory(roots) {
  const latest = new Map();
  for (const root of roots) {
    for (const probe of await listProbes(root).catch(() => [])) {
      if ((probe.host ?? "local") !== "local" || probe.status !== "ok") continue;
      const previous = latest.get(probe.type);
      if (!previous || Date.parse(probe.finished_at) > Date.parse(previous.finished_at)) latest.set(probe.type, probe);
    }
  }
  return [...latest.values()].sort((left, right) => left.type.localeCompare(right.type))
    .map((probe) => ({ type: probe.type, finished_at: probe.finished_at, summary: probe.summary ?? null }));
}

/** La ficha de la máquina, del estado de Nilo. `extra` son las secciones que añaden otros (S4). */
export async function machineCard({ env = process.env, now = new Date(), projects = [], extra = {} } = {}) {
  const identity = await machineIdentity(env);
  const machine = await readMachine(env).catch(() => null);
  const accounts = [...new Set([...(machine?.projects ?? []).map((project) => project.account), ...Object.keys(machine?.accounts ?? {})])].sort();
  const { wakes } = await wakeRuns({ env });
  const launch = wakes.find((wake) => wake.outcome === "launched" || wake.outcome === "failed");
  return { schema_version: "1.0.0", machine_id: identity.machine_id, name: identity.name, type: machine?.type ?? null,
    projects: projects.map(({ project_id: id, name }) => ({ project_id: id, name })), accounts,
    last_wake_at: toHour(wakes[0]?.at ?? null), last_launch: launch ? { at: launch.at, outcome: launch.outcome } : null,
    inventory: await localInventory(projects.map((project) => project.root)), ...extra, updated_at: toHour(now.toISOString()) };
}

/**
 * Publica en el clon las fichas de esta máquina y de los proyectos de los que
 * es casa, sin commitear: lo sube `hubSync`. Un proyecto cuya casa es otra
 * máquina (otro clon del mismo repo) no se publica desde aquí: se dice por qué.
 */
export async function publishCards({ env = process.env, now = new Date(), extra = async () => ({}) } = {}) {
  const { machine_id: machineId } = await machineIdentity(env);
  const projects = [], skipped = [];
  for (const root of await hubProjects(env)) {
    const installed = await containingProject(root).catch(() => null);
    if (!installed || !sameRoot(installed, root)) { skipped.push({ root, why: t("ya no es un proyecto de Nilo") }); continue; }
    const { project_id: projectId, name } = await projectIdentity(root);
    const owner = await projectOwner(hubPaths(env).clone, projectId);
    if (owner && owner !== machineId) { skipped.push({ root, project_id: projectId, why: t`su casa en el hub es ${owner}: sólo esa máquina publica su ficha` }); continue; }
    await writeHubFile(env, `projects/${projectId}/card.json`, await projectCard(root, { env, machineId, now }));
    projects.push({ root, project_id: projectId, name });
  }
  await writeHubFile(env, `nodes/${machineId}/card.json`, await machineCard({ env, now, projects, extra: await extra(projects) }));
  return { machine: machineId, projects: projects.map(({ project_id: id }) => id), ...(skipped.length ? { skipped } : {}) };
}
