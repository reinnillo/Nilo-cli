import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { hashWorkingFile, workingTreePaths } from "#core/git";

/**
 * Modo flash (8.0.0): un desarrollo, una corrección o un parche que surge a
 * última hora y no puede esperar al flujo normal.
 *
 * El flujo normal pone la garantía antes de producción: árbol, claims, runner,
 * Quality Plan y recibo, sobre un candidato commiteado. Para una urgencia ese
 * orden es el problema. Un flash lo invierte sin perder la garantía:
 *
 *   1. El propietario pide algo urgente; su petición autoriza el despliegue.
 *   2. Nilo lo investiga y deja al developer la indicación de qué codear, en qué
 *      rutas, con qué prueba específica y cómo se despliega.
 *   3. El developer codea y la prueba específica pasa antes de seguir.
 *   4. El orchestrator despliega sin commit ni push.
 *   5. Después, el architect verifica y abre la unit de revisión, que va directa
 *      al auditor: con PASS se commitea y pushea; si no, vuelve al developer.
 *
 * Todo queda en un registro (`.Nilo/work/flash/<ID>.json`) y en su documento
 * legible (`<ID>.md`), que dice qué se pidió, qué se hizo, cómo se probó, cuándo
 * se desplegó y qué queda por hacer en el flujo normal.
 */

export const FLASH_SCHEMA_VERSION = "1.0.0";
export const FLASH_STATES = Object.freeze(["INVESTIGATING", "CODING", "READY_TO_DEPLOY", "DEPLOYED", "IN_REVIEW", "APPROVED", "DONE"]);
const FLASH_ID = /^FLASH-\d{3,}$/;

export function flashDirectory(root) {
  return join(harnessPaths(root).work, "flash");
}

const recordPath = (root, id) => join(flashDirectory(root), `${id}.json`);
const documentPath = (root, id) => join(flashDirectory(root), `${id}.md`);
const now = () => new Date().toISOString();

async function flashIds(root) {
  const directory = flashDirectory(root);
  if (!(await exists(directory))) return [];
  return (await readdir(directory)).filter((name) => /^FLASH-\d{3,}\.json$/.test(name)).map((name) => name.slice(0, -5)).sort();
}

export async function readFlash(root, id) {
  assertString(id, "id", { pattern: FLASH_ID });
  const path = recordPath(root, id);
  if (!(await exists(path))) throw new Error(`FLASH-UNKNOWN: no hay un flash ${id}`);
  return readJson(path);
}

const bullets = (values, empty = "- (ninguno)") => (values?.length ? values.map((value) => `- \`${value}\``).join("\n") : empty);
const tail = (text, size = 1500) => String(text ?? "").trim().slice(-size);

/** El documento del flash: lo que se retoma después con el flujo normal. */
export function renderFlashDocument(flash) {
  const lines = [`# ${flash.id} — cambio flash`, "", `Estado: **${flash.status}** · abierto ${flash.requested.at} · actualizado ${flash.updated_at}`, "",
    "## Petición", "", flash.requested.text, "", `Pedido por: ${flash.requested.by}. ${flash.authorization}`, ""];
  if (flash.brief) {
    lines.push("## Investigación e indicación al developer", "", `Por ${flash.brief.agent_id}, ${flash.brief.at}.`, "", flash.brief.instruction, "",
      "Rutas:", bullets(flash.brief.paths), "", `Prueba específica: \`${flash.brief.test}\``, "", `Despliegue: \`${flash.brief.deploy}\``, "");
  }
  for (const round of flash.rounds ?? []) {
    lines.push(`## Ronda ${round.n}`, "", `Abierta ${round.opened_at}: ${round.reason}`, "");
    for (const delivery of round.deliveries) {
      lines.push(`- Entrega de ${delivery.agent_id} (${delivery.at}): ${delivery.summary}`,
        `  - Cambios: ${delivery.changed.length ? delivery.changed.map((path) => `\`${path}\``).join(", ") : "ninguno"}`,
        `  - Prueba: ${delivery.test.passed ? "PASS" : `FAIL (exit ${delivery.test.exit_code})`}`);
    }
    lines.push("");
  }
  if (flash.deployments?.length) {
    lines.push("## Despliegues", "", ...flash.deployments.map((entry) => `- ${entry.at} por ${entry.agent_id}: ${entry.passed ? "desplegado" : `falló (exit ${entry.exit_code})`} — \`${entry.command}\``), "");
  }
  if (flash.verifications?.length) {
    lines.push("## Verificación del architect", "", ...flash.verifications.map((entry) => `- ${entry.at} ${entry.agent_id}: ${entry.verdict} — ${entry.notes}`), "");
  }
  if (flash.review_unit) lines.push(`Unit de revisión: \`${flash.review_unit}\` (va directa al auditor).`, "");
  if (flash.audits?.length) {
    lines.push("## Auditoría", "", ...flash.audits.map((entry) => `- ${entry.at} ${entry.agent_id}: ${entry.verdict} — ${entry.notes}`), "");
  }
  if (flash.commit) {
    lines.push("## Commit", "", `\`${flash.commit.sha}\` en \`${flash.commit.branch}\` (${flash.commit.pushed ? "pusheado" : `sin push: ${flash.commit.push_error}`}), ${flash.commit.at}.`, "");
  }
  lines.push("## Pendiente en el flujo normal", "",
    flash.status === "DONE" ? "Nada: el cambio quedó auditado, commiteado y pusheado."
      : "Este cambio está o estará en producción sin commit. Retómalo con este documento: el architect lo verifica, "
        + "la unit de revisión lo audita y sólo con su PASS se commitea y pushea.", "");
  return lines.join("\n");
}

async function save(root, flash) {
  const value = { ...flash, updated_at: now() };
  await mkdir(flashDirectory(root), { recursive: true });
  await writeJsonAtomic(recordPath(root, value.id), value);
  await writeFile(documentPath(root, value.id), renderFlashDocument(value), "utf8");
  return value;
}

/** Lo que el árbol tiene sucio ahora, ruta a ruta, con su contenido: el punto de partida del flash. */
function treeSnapshot(root) {
  return Object.fromEntries(workingTreePaths(root).filter((path) => !path.startsWith(".Nilo/") && !path.startsWith(".claude/"))
    .map((path) => [path, hashWorkingFile(root, path)]));
}

/**
 * `nilo flash:start`: abre un flash con la petición urgente. La petición del
 * propietario es la autorización del despliegue y queda escrita.
 */
export async function startFlash({ project = ".", request, requestedBy = "propietario" } = {}) {
  assertString(request, "request", { min: 12 });
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const last = (await flashIds(root)).map((id) => Number(id.slice(6))).reduce((max, value) => Math.max(max, value), 0);
    const id = `FLASH-${String(last + 1).padStart(3, "0")}`;
    const flash = await save(root, { schema_version: FLASH_SCHEMA_VERSION, id, status: "INVESTIGATING",
      requested: { text: request.trim(), by: String(requestedBy).trim() || "propietario", at: now() },
      authorization: "La petición urgente del propietario autoriza desplegar este cambio sin el flujo normal; la revisión posterior es obligatoria.",
      brief: null, baseline: null, rounds: [], deployments: [], verifications: [], review_unit: null, audits: [], commit: null });
    return { ...flash, document: relative(root, documentPath(root, id)).replaceAll("\\", "/") };
  });
}

/**
 * `nilo flash:brief`: la investigación hecha indicación para el developer. Fija
 * las rutas que el flash puede tocar, la prueba específica y el comando de
 * despliegue del proyecto, y abre la primera ronda de código.
 */
export async function briefFlash({ project = ".", id, agentId, instruction, paths = [], test, deploy } = {}) {
  assertString(agentId, "agent-id");
  assertString(instruction, "instruction", { min: 12 });
  assertString(test, "test", { min: 3 });
  assertString(deploy, "deploy", { min: 3 });
  const declared = [...new Set((paths ?? []).map((path) => String(path).trim().replaceAll("\\", "/")).filter(Boolean))];
  if (!declared.length) throw new Error("FLASH-PATHS-REQUIRED: el brief dice qué rutas puede tocar el developer (--path, repetible)");
  if (declared.some((path) => path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.split("/").includes(".."))) {
    throw new Error("FLASH-PATHS-INVALID: las rutas son relativas al proyecto y no salen de él");
  }
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const flash = await readFlash(root, id);
    if (flash.status !== "INVESTIGATING") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; el brief se da al investigar`);
    return save(root, { ...flash, status: "CODING",
      brief: { agent_id: agentId, instruction: instruction.trim(), paths: declared.sort(), test: test.trim(), deploy: deploy.trim(), at: now() },
      baseline: treeSnapshot(root),
      rounds: [{ n: 1, opened_at: now(), reason: "indicación inicial", return_to: "deploy", deliveries: [] }] });
  });
}

export async function showFlash({ project = ".", id } = {}) {
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  return { ...flash, document: relative(root, documentPath(root, id)).replaceAll("\\", "/") };
}

export async function listFlashes({ project = ".", open = false } = {}) {
  const root = await resolveProject(project);
  const flashes = [];
  for (const id of await flashIds(root)) {
    const flash = await readJson(recordPath(root, id));
    if (open && flash.status === "DONE") continue;
    flashes.push({ id, status: flash.status, request: flash.requested.text, updated_at: flash.updated_at, review_unit: flash.review_unit });
  }
  return { flashes };
}

/** Los flashes abiertos, en orden: lo primero que `next` conduce. */
export async function openFlashes(root) {
  const open = [];
  for (const id of await flashIds(root)) {
    const flash = await readJson(recordPath(root, id)).catch(() => null);
    if (flash && flash.status !== "DONE") open.push(flash);
  }
  return open;
}
