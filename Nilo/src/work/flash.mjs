import { spawn } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, describedPattern, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { git, hashWorkingFile, workingTreePaths } from "#core/git";
import { createWorkItem, updateWorkItem } from "#work/work-items";
import { readInitiativeTree } from "#work/unit-placement";
import { TREE_LIMITS } from "#work/phase-kinds";
import { pathMatchesPattern } from "#execution/code-unit";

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
const FLASH_ID = describedPattern(/^FLASH-\d{3,}$/, "FLASH- seguido de al menos 3 dígitos (FLASH-001)");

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
    // Se despliega desde el árbol de trabajo: lo que ya estaba sin commitear viaja con el flash, y se dice.
    const foreign = Object.keys(flash.baseline ?? {});
    if (foreign.length) {
      lines.push("Cambios ajenos que ya estaban sin commitear al empezar y viajan en el despliegue (no entran en su commit):",
        bullets(foreign), "");
    }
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

/** Todos los flashes, abiertos y cerrados, en orden. */
export async function readFlashes(root) {
  const flashes = [];
  for (const id of await flashIds(root)) {
    const flash = await readJson(recordPath(root, id)).catch(() => null);
    if (flash) flashes.push(flash);
  }
  return flashes;
}

/** Los flashes abiertos, en orden: lo primero que `next` conduce. */
export async function openFlashes(root) {
  return (await readFlashes(root)).filter((flash) => flash.status !== "DONE");
}

/** Ejecuta un comando del proyecto como lo escribiría el developer, con límite de tiempo. Nunca lanza. */
export function runShell(command, { cwd, timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const startedAt = now();
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    let output = "";
    const keep = (chunk) => { output = `${output}${chunk}`.slice(-65_536); };
    child.stdout?.on("data", keep); child.stderr?.on("data", keep);
    const timer = setTimeout(() => { child.kill(); resolve({ exit_code: -1, output: `${output}\ntimeout tras ${timeoutMs} ms`, started_at: startedAt, finished_at: now() }); }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => { clearTimeout(timer); resolve({ exit_code: -1, output: error.message, started_at: startedAt, finished_at: now() }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ exit_code: code ?? -1, output, started_at: startedAt, finished_at: now() }); });
  });
}

const covered = (path, paths) => paths.some((pattern) => pathMatchesPattern(path, pattern) || path.startsWith(`${pattern.replace(/\/+$/, "")}/`));

/**
 * Lo que el flash cambió desde su brief, ruta a ruta, y la huella de ese
 * contenido. Lo que ya estaba sucio y sigue igual no es del flash.
 */
function flashChanges(root, flash) {
  const baseline = flash.baseline ?? {};
  const current = treeSnapshot(root);
  const changed = [...new Set([...Object.keys(current), ...Object.keys(baseline)])]
    .filter((path) => current[path] !== baseline[path]).sort();
  const fingerprint = sha256(changed.map((path) => [path, current[path] ?? hashWorkingFile(root, path) ?? null]));
  return { changed, fingerprint };
}

const currentRound = (flash) => flash.rounds.at(-1);

/**
 * `nilo flash:deliver`: el developer entrega. Sólo cuenta lo que tocó dentro de
 * las rutas del brief; la prueba específica corre en el host y, en verde, el
 * cambio queda listo para desplegar con la huella de lo probado.
 */
export async function deliverFlash({ project = ".", id, agentId, summary } = {}) {
  assertString(agentId, "agent-id");
  assertString(summary, "summary", { min: 8 });
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  if (flash.status !== "CODING") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; se entrega mientras se codea`);
  const { changed, fingerprint } = flashChanges(root, flash);
  if (!changed.length) throw new Error(`FLASH-NOTHING-DELIVERED: ${id} no tiene cambios desde su brief en ${flash.brief.paths.join(", ")}`);
  const outside = changed.filter((path) => !covered(path, flash.brief.paths));
  if (outside.length) {
    throw new Error(`FLASH-OUT-OF-SCOPE: ${id} sólo puede tocar ${flash.brief.paths.join(", ")}; también cambió ${outside.join(", ")}. `
      + "Deshaz esos cambios o, si de verdad hacen falta, ábrelos en otro flash");
  }
  const result = await runShell(flash.brief.test, { cwd: root });
  const passed = result.exit_code === 0;
  return withLock(harnessPaths(root).locks, "control", async () => {
    const fresh = await readFlash(root, id);
    const round = currentRound(fresh);
    const delivery = { agent_id: agentId, summary: summary.trim(), at: now(), changed, fingerprint,
      test: { command: fresh.brief.test, exit_code: result.exit_code, passed, output: tail(result.output) } };
    return save(root, { ...fresh, status: passed ? "READY_TO_DEPLOY" : "CODING",
      rounds: [...fresh.rounds.slice(0, -1), { ...round, deliveries: [...round.deliveries, delivery] }] });
  });
}

/**
 * `nilo flash:deploy --apply`: el orchestrator despliega lo probado, sin commit
 * ni push. Si el árbol ya no es lo que pasó la prueba, no se despliega: vuelve
 * a codearse y a entregarse.
 */
export async function deployFlash({ project = ".", id, agentId, apply = false } = {}) {
  assertString(agentId, "agent-id");
  if (!apply) throw new Error("flash:deploy requiere --apply: ejecuta el comando de despliegue del proyecto");
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  if (flash.status !== "READY_TO_DEPLOY") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; se despliega lo entregado con su prueba en verde`);
  const tested = currentRound(flash).deliveries.at(-1);
  if (flashChanges(root, flash).fingerprint !== tested.fingerprint) {
    await withLock(harnessPaths(root).locks, "control", async () => save(root, { ...(await readFlash(root, id)), status: "CODING" }));
    throw new Error(`FLASH-TREE-CHANGED: el árbol de ${id} cambió después de su prueba; lo probado ya no es lo que se desplegaría. `
      + `Vuelve a entregar: nilo flash:deliver --id ${id} --agent-id ID --summary TEXT`);
  }
  const result = await runShell(flash.brief.deploy, { cwd: root, timeoutMs: 30 * 60_000 });
  const passed = result.exit_code === 0;
  return withLock(harnessPaths(root).locks, "control", async () => {
    const fresh = await readFlash(root, id);
    const deployment = { agent_id: agentId, at: now(), command: fresh.brief.deploy, exit_code: result.exit_code, passed,
      fingerprint: tested.fingerprint, round: currentRound(fresh).n, output: tail(result.output) };
    // Una ronda abierta por el auditor vuelve a él tras redesplegar (X4).
    const next = !passed ? "READY_TO_DEPLOY" : currentRound(fresh).return_to === "auditor" ? "IN_REVIEW" : "DEPLOYED";
    return save(root, { ...fresh, status: next, deployments: [...fresh.deployments, deployment] });
  });
}

/** Las rutas que un flash abre al write-gate: las de su brief, mientras se codea. */
export function flashWritable(flash, path) {
  return flash?.status === "CODING" && Boolean(flash.brief) && covered(path, flash.brief.paths);
}

/**
 * El paso exacto de un flash según su estado (X5): lo que `next` da mientras
 * haya uno abierto, antes que cualquier otra unit. Ninguno espera al
 * propietario: su petición ya autorizó el despliegue.
 */
export function flashStep(flash) {
  const id = flash.id;
  const developers = [...new Set(flash.rounds.flatMap((round) => round.deliveries.map((delivery) => delivery.agent_id)))];
  const round = flash.rounds.at(-1);
  switch (flash.status) {
    case "INVESTIGATING":
      return { do: "Investigar la urgencia y dejar al developer su indicación", command: `nilo flash:brief --id ${id} --agent-id ID --instruction TEXT --path PATH --test COMMAND --deploy COMMAND`,
        why: `flash ${id}: "${flash.requested.text}". Di qué codear, en qué rutas, con qué prueba específica y cómo se despliega (DEPLOYMENT.md)` };
    case "CODING":
      return { do: "Delegar el cambio flash al developer y que entregue con su prueba específica", command: `nilo flash:deliver --id ${id} --agent-id ID --summary TEXT`,
        why: `flash ${id}, ronda ${round.n} (${round.reason}): ${flash.brief.instruction}. Sólo ${flash.brief.paths.join(", ")}; prueba: ${flash.brief.test}` };
    case "READY_TO_DEPLOY": {
      const failed = flash.deployments.at(-1)?.round === round.n && !flash.deployments.at(-1).passed;
      return { do: "Desplegar el cambio flash, sin commit ni push", command: `nilo flash:deploy --id ${id} --agent-id ID --apply`,
        why: `flash ${id}: la prueba específica pasó${failed ? `; el último despliegue falló (exit ${flash.deployments.at(-1).exit_code})` : ""}. Despliegue: ${flash.brief.deploy}` };
    }
    case "DEPLOYED":
      return { do: "Delegar al architect la verificación de lo desplegado", command: `nilo flash:verify --id ${id} --agent-id ID --verdict OK|ISSUES --notes TEXT`,
        why: `flash ${id} está en producción sin commit: el architect comprueba que hace lo pedido; con OK abre la unit de revisión para el auditor` };
    case "IN_REVIEW":
      return { do: "Delegar al auditor la unit de revisión del flash", command: `nilo flash:audit --id ${id} --agent-id ID --verdict PASS|FAIL --notes TEXT`,
        why: `flash ${id}, unit ${flash.review_unit}: el auditor no puede ser ${developers.join(", ") || "quien lo codeó"}; con PASS se commitea y pushea, con FAIL vuelve al developer` };
    case "APPROVED":
      return { do: "Commitear y pushear el cambio flash aprobado", command: `nilo flash:commit --id ${id} --agent-id ID --apply`,
        why: flash.commit?.push_error ? `flash ${id} ya está commiteado (${flash.commit.sha}) y el push falló: ${flash.commit.push_error}`
          : `flash ${id} tiene el PASS del auditor: se commitea lo que se probó y desplegó` };
    default:
      return null;
  }
}

export const REVIEW_INITIATIVE = "revisiones-flash";

/**
 * Dónde va la unit de revisión: un bloque por flash en la initiative de
 * revisiones, en una fase de verificación, abriendo sesión o fase cuando la
 * actual llega a su tope (`TREE_LIMITS`).
 */
async function reviewPlacement(root, flash) {
  const newPhase = { phaseTitle: "Revisiones flash", phaseKind: "verificacion",
    phaseDeliverable: "Cada cambio flash revisado, auditado y commiteado", phaseExitCriteria: "Ninguna unit de revisión flash abierta" };
  const newSession = { sessionTitle: "Cambios desplegados en flash", sessionGoal: "Auditar y commitear lo que se desplegó con urgencia" };
  const newBlock = { blockTitle: `Revisión de ${flash.id}`, blockScope: flash.brief.paths };
  const tree = (await readInitiativeTree(root, REVIEW_INITIATIVE))?.tree;
  const phase = [...(tree?.phases ?? [])].reverse().find((entry) => entry.kind === "verificacion");
  if (!phase) return { ...newPhase, ...newSession, ...newBlock };
  const session = [...(phase.sessions ?? [])].reverse().find((entry) => (entry.blocks ?? []).length < TREE_LIMITS.blocks_per_session);
  if (session) return { phase: phase.id, session: session.id, ...newBlock };
  if ((phase.sessions ?? []).length < TREE_LIMITS.sessions_per_phase) return { phase: phase.id, ...newSession, ...newBlock };
  return { ...newPhase, ...newSession, ...newBlock };
}

/** La unit de revisión: la traza del flash en el plan, asignada directamente al auditor. */
async function createReviewUnit(root, flash) {
  const placement = await reviewPlacement(root, flash);
  const unit = await createWorkItem(root, { initiativeId: REVIEW_INITIATIVE, kind: "general", assignedRole: "auditor", deliverable: "report",
    risk: "medium", goal: `Revisar el cambio flash ${flash.id} ya desplegado: ${flash.requested.text}`.slice(0, 240),
    readSet: flash.brief.paths, writeSet: [], tests: [flash.brief.test],
    acceptance: [`La prueba específica del flash pasa: ${flash.brief.test}`, "El cambio desplegado hace lo que pidió la urgencia y nada más",
      `Documento: .Nilo/work/flash/${flash.id}.md`], ...placement });
  return unit.id;
}

const newRound = (flash, reason, returnTo) => ({ n: flash.rounds.length + 1, opened_at: now(), reason, return_to: returnTo, deliveries: [] });

/**
 * `nilo flash:verify`: el architect comprueba lo desplegado. Con OK abre la
 * unit de revisión, que va directa al auditor; con problemas, otra ronda de
 * código que vuelve a él tras redesplegar.
 */
export async function verifyFlash({ project = ".", id, agentId, verdict, notes } = {}) {
  assertString(agentId, "agent-id");
  assertString(notes, "notes", { min: 8 });
  if (!["OK", "ISSUES"].includes(verdict)) throw new Error("FLASH-VERDICT-INVALID: el architect verifica con OK o ISSUES");
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  if (flash.status !== "DEPLOYED") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; el architect verifica lo desplegado`);
  const verification = { agent_id: agentId, verdict, notes: notes.trim(), at: now() };
  if (verdict === "ISSUES") {
    return withLock(harnessPaths(root).locks, "control", async () => {
      const fresh = await readFlash(root, id);
      return save(root, { ...fresh, status: "CODING", verifications: [...fresh.verifications, verification],
        rounds: [...fresh.rounds, newRound(fresh, `el architect encontró: ${notes.trim()}`, "deploy")] });
    });
  }
  const reviewUnit = flash.review_unit ?? await createReviewUnit(root, flash);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const fresh = await readFlash(root, id);
    return save(root, { ...fresh, status: "IN_REVIEW", review_unit: reviewUnit, verifications: [...fresh.verifications, verification] });
  });
}

/**
 * `nilo flash:audit`: el auditor de la unit de revisión juzga el cambio. No
 * puede haber codeado ninguna ronda del flash. Con FAIL vuelve al developer y,
 * tras redesplegar, directamente al auditor.
 */
export async function auditFlash({ project = ".", id, agentId, verdict, notes } = {}) {
  assertString(agentId, "agent-id");
  assertString(notes, "notes", { min: 4 });
  if (!["PASS", "FAIL"].includes(verdict)) throw new Error("FLASH-VERDICT-INVALID: el auditor dictamina PASS o FAIL");
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  if (flash.status !== "IN_REVIEW") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; se audita en revisión`);
  const developers = new Set(flash.rounds.flatMap((round) => round.deliveries.map((delivery) => delivery.agent_id)));
  if (developers.has(agentId)) {
    throw new Error(`FLASH-AUDITOR-NOT-INDEPENDENT: ${agentId} codeó ${id}; lo audita otro agente (developers: ${[...developers].join(", ")})`);
  }
  const audit = { agent_id: agentId, verdict, notes: notes.trim(), at: now(), unit: flash.review_unit };
  return withLock(harnessPaths(root).locks, "control", async () => {
    const fresh = await readFlash(root, id);
    if (verdict === "PASS") {
      if (fresh.review_unit) await updateWorkItem(root, fresh.review_unit, { status: "AWAITING_ORCHESTRATOR" });
      return save(root, { ...fresh, status: "APPROVED", audits: [...fresh.audits, audit] });
    }
    return save(root, { ...fresh, status: "CODING", audits: [...fresh.audits, audit],
      rounds: [...fresh.rounds, newRound(fresh, `el auditor encontró: ${notes.trim()}`, "auditor")] });
  });
}

/**
 * `nilo flash:commit --apply`: con el PASS del auditor, commitea sólo lo del
 * flash (sus cambios y su documento), lo pushea y cierra la unit de revisión.
 * Lo ajeno que haya en el árbol no entra.
 */
export async function commitFlash({ project = ".", id, agentId, apply = false } = {}) {
  assertString(agentId, "agent-id");
  if (!apply) throw new Error("flash:commit requiere --apply: commitea y pushea el cambio flash");
  const root = await resolveProject(project);
  const flash = await readFlash(root, id);
  if (flash.status !== "APPROVED") throw new Error(`FLASH-STATE: ${id} está en ${flash.status}; sólo el PASS del auditor se commitea`);
  if (flash.commit?.sha && !flash.commit.pushed) return pushFlash(root, flash, agentId);
  // Se commitea lo que se probó y se desplegó, no lo que haya ahora en el
  // árbol: lo ajeno que apareció después no es del flash. El documento vive en
  // `.Nilo`, que el proyecto no versiona: el commit lo cita.
  const paths = flash.rounds.at(-1).deliveries.at(-1).changed;
  git(root, ["add", "--", ...paths]);
  const request = flash.requested.text.replace(/\s+/g, " ").trim();
  const short = request.length <= 60 ? request : `${request.slice(0, 60).replace(/\s+\S*$/, "")}…`;
  const subject = `fix(flash): ${short} (${id})`;
  git(root, ["commit", "-m", subject, "-m", `Cambio flash desplegado, verificado por el architect y auditado.\nDocumento: .Nilo/work/flash/${id}.md`, "--", ...paths]);
  const committed = { ...flash, commit: { agent_id: agentId, sha: git(root, ["rev-parse", "HEAD"]), branch: git(root, ["rev-parse", "--abbrev-ref", "HEAD"]), pushed: false } };
  return pushFlash(root, committed, agentId);
}

/** Pushea el commit del flash; sin push sigue APPROVED y `flash:commit` lo reintenta sin volver a commitear. */
async function pushFlash(root, flash, agentId) {
  const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { optional: true });
  const remote = upstream ? null : (git(root, ["remote"], { optional: true }) ?? "").split(/\r?\n/).filter(Boolean)[0];
  let pushed = false; let pushError = null;
  if (upstream || remote) {
    try { git(root, upstream ? ["push"] : ["push", "-u", remote, flash.commit.branch]); pushed = true; } catch (error) { pushError = error.message; }
  } else pushError = "el repositorio no tiene remoto";
  return withLock(harnessPaths(root).locks, "control", async () => {
    const fresh = await readFlash(root, flash.id);
    if (pushed && fresh.review_unit) await updateWorkItem(root, fresh.review_unit, { status: "DONE" });
    return save(root, { ...fresh, status: pushed ? "DONE" : "APPROVED",
      commit: { ...flash.commit, agent_id: agentId, pushed, ...(pushError ? { push_error: pushError } : {}), at: now() } });
  });
}
