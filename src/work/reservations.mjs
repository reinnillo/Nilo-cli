import { p, t } from "#core/texts";
import { readLiveClaims } from "#work/claim-liveness";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { scmFor } from "#core/scm";
import { projectRelative, writeOutsideProblem } from "#core/project-boundary";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { forgetScopedText, scopedText } from "#core/read-scope";
import { compilePathPattern, pathMatchesPattern, patternsIntersect } from "#execution/code-unit";
import { unitFile } from "#work/unit-ref";
import { getWorkItem, listWorkItems, unitWritePaths } from "#work/work-items";
import { areaDecision, harnessArea } from "#work/harness-areas";
import { isHostProtection, noteSessionEdit } from "#governance/host-protection";
import { uiPathsProblem } from "#work/ui-paths";
import { UI_ROLE } from "#agents/roles";
import { DELIVERED_STATUSES, isClosed, isOpenStatus } from "#work/unit-states";
import { readUnitCodeRun } from "#work/candidate";
import { unitLocation } from "#work/unit-storage";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { blockSiblings } from "#work/blocks";
import { providerMemoryDecision } from "#knowledge/memory-intake";
import { listArchitectureContracts, protectedHits, protectedWriter } from "#quality/architecture";
import { sessionPurpose } from "#agents/session-purpose";

/**
 * La reserva de una unit (9.0.0): las rutas que son suyas mientras trabaja.
 *
 * Es su write-set más sus extensiones, las rutas que escribió fuera de él y que
 * nadie más tenía reservadas (L1). Lo que una unit cambió es lo que cubre su
 * reserva (L2): con reservas disjuntas, el dueño de cada ruta se sabe sin
 * medirlo. Hasta 8.1.0 se deducía de git (la foto del árbol al abrir la ronda,
 * los escritores en curso y las entregas ajenas por contenido), y cada medida
 * fallaba a su manera (#64, #65, #71, #84).
 */

function reservationFile(root, unitId) {
  return unitFile(harnessPaths(root).reservations, unitId);
}

/**
 * Las extensiones registradas de la unit: `[{ path, at, ... }]`. En una decisión
 * las piden las reservas vivas y el estado de cada bloque: se leen una vez.
 */
export async function readExtensions(root, unitId) {
  const text = await scopedText(reservationFile(root, unitId)).catch(() => null);
  let document = null;
  try { document = text === null ? null : JSON.parse(text); } catch { /* ilegible: como sin extensiones, igual que hasta ahora */ }
  return Array.isArray(document?.extensions) ? document.extensions : [];
}

/**
 * La reserva de `unitId` con el write-set `writePaths` (el de la unit, o el de su
 * run con la autorización de alcance del debugger).
 */
export async function unitReservation(root, unitId, writePaths = []) {
  const extensions = await readExtensions(root, unitId);
  return { unit_id: unitId, write_paths: [...writePaths], extensions,
    patterns: [...new Set([...writePaths, ...extensions.map((entry) => entry.path)])] };
}

export function reservationCovers(reservation, path) {
  return (reservation?.patterns ?? []).some((pattern) => pathMatchesPattern(path, pattern));
}

/**
 * ¿Cubre alguna de `reservations` la ruta? Con la regla de `reservationCovers`,
 * pero cada patrón se traduce una vez (RD2, 1.6.0): quien mide todo el árbol
 * contra las reservas no repite la traducción por ruta.
 */
export function reservationsMatcher(reservations = []) {
  const matchers = [...new Set(reservations.flatMap((reservation) => reservation?.patterns ?? []))].map(compilePathPattern);
  return (path) => matchers.some((matches) => matches(path));
}

/** ¿Pisa el write-set `writeSet` alguna ruta de la reserva? */
export function reservationOverlaps(reservation, writeSet = []) {
  return writeSet.some((pattern) => (reservation?.patterns ?? []).some((reserved) => patternsIntersect(pattern, reserved)));
}

/**
 * El write-set con que se mide el candidato de un run: el de su contrato y las
 * rutas que una autorización de alcance concedió al debugger.
 */
export function candidateWritePaths(run) {
  return [...new Set([...(run?.unit?.scope?.write_paths ?? []),
    ...(run?.debug_rounds ?? []).flatMap((round) => round.scope_authorization?.paths ?? [])])];
}

async function jsonFiles(folder) {
  if (!(await exists(folder))) return [];
  const names = (await readdir(folder)).filter((name) => name.endsWith(".json"));
  return (await Promise.all(names.map((name) => readJson(join(folder, name)).catch(() => null)))).filter(Boolean);
}

/** Los claims vivos de units, sin moverlos a recovery: eso es de `claims`, que lo hace bajo su lock. */
export async function liveUnitClaims(root, now = Date.now()) {
  return (await readLiveClaims(root, now)).filter((claim) => claim.work_item_id);
}

/**
 * Un claim escribe en la unit si es del debugger, o trae write-set y es de su
 * rol asignado (de cualquiera salvo el auditor, si la unit no lo asigna).
 */
export function claimWrites(claim, item) {
  if (claim.role === "debugger") return true;
  if (!claim.write_set?.length) return false;
  return item.assigned_role ? claim.role === item.assigned_role : claim.role !== "auditor";
}

/**
 * ¿Entregó la unit algo que sigue sin cerrar? Una ronda o una vuelta del debugger
 * en su run, o espera auditoría. Una sesión del debugger abierta también la
 * sostiene (N2, 9.0.0): quien la pidió soltó su claim y el debugger sigue con su
 * trabajo, sin que la reserva se apague entre los dos.
 */
function delivered(item, run) {
  return (DELIVERED_STATUSES.includes(item.status) && isOpenStatus(item.status)) || run?.state === "DEBUGGING" || (run?.rounds ?? []).some((round) => round.developer)
    || (run?.debug_rounds ?? []).some((round) => round.diff);
}

/** El run de la unit, o null si falta o no se lee. */
const readRun = (root, id) => readUnitCodeRun(root, id).catch(() => null);

/**
 * Cuando una reserva puede apagarse (se soltó o venció el claim de quien la
 * trabajaba), sus extensiones se borran si la unit no entregó nada (L3, 9.0.0):
 * sin entrega la reserva deja de estar viva, y no pueden volver a ser suyas al
 * reclamarla otra vez. Con entrega sigue viva hasta que la unit se cierra.
 */
export async function settleReservation(root, item) {
  if (isClosed(item.status) || delivered(item, item.kind === "code" ? await readRun(root, item.id) : null)) return false;
  return dropReservation(root, item.id);
}

/**
 * Las reservas vivas (L1, 9.0.0): las de las units que no están en `DONE` y
 * tienen un claim de escritura vivo o ya entregaron. Una reserva no acaba al
 * soltar el claim: lo que la unit entregó sigue en el árbol hasta que se cierra,
 * y otra unit no puede escribir encima mientras espera auditoría.
 *
 * Cada una lleva su titular: el claim de escritura vivo, con el `agent_id` del
 * subagente si se ligó (`claim:bind`), o `null` si nadie la trabaja ahora.
 * `items` son las units ya leídas; sin ellas, las de `listWorkItems`.
 */
export async function liveReservations(root, items = null) {
  const claims = await liveUnitClaims(root);
  const reservations = [];
  for (const item of items ?? await listWorkItems(root)) {
    const reservation = await liveReservation(root, item, claims);
    if (reservation) reservations.push(reservation);
  }
  return reservations;
}

/** La reserva viva de una unit, con la regla de `liveReservations`, o `null`. `claims`: los vivos, si ya se leyeron. */
export async function liveReservation(root, item, claims = null) {
  if (isClosed(item.status)) return null;
  const writer = (claims ?? await liveUnitClaims(root)).find((claim) => claim.work_item_id === item.id && claimWrites(claim, item)) ?? null;
  const run = item.kind === "code" ? await readRun(root, item.id) : null;
  if (!writer && !delivered(item, run)) return null;
  const reservation = await unitReservation(root, item.id, run ? candidateWritePaths(run) : item.write_set ?? []);
  if (!reservation.patterns.length) return null;
  return { ...reservation, kind: item.kind ?? null, status: item.status, forbidden_paths: run?.unit?.scope?.forbidden_paths ?? [],
    holder: writer ? { owner: writer.owner, role: writer.role, claim_id: writer.claim_id, agent_id: writer.agent_id ?? null } : null };
}

/**
 * La reserva viva que retiene a `item` si escribe `writeSet`, o `null` (L1,
 * 9.0.0): la de otra unit que su write-set pisa, también si ya entregó. Se
 * juzga y se commitea en cuanto llega (VF2, 1.7.0), así que `item` espera ese
 * cierre y parte de lo commiteado: escribir encima mezclaría las dos entregas.
 *
 * Sólo si `item` ya entregó lo suyo sobre los mismos ficheros no lo retiene una
 * hermana de su bloque (`blockSiblings`) que nadie trabaja ahora: sus entregas
 * ya están mezcladas y se juzgan juntas, así que la que reprueba tiene que poder
 * corregirse. Con titular sí retiene: dos escritores no comparten fichero.
 * `claim` y el lote la preguntan aquí; `reservations` son las vivas, si
 * ya se leyeron, y `siblings` el predicado del bloque, si ya se tiene.
 */
export async function retainingReservation(root, item, writeSet, { reservations = null, siblings = blockSiblings(root) } = {}) {
  let mixed = null;
  for (const entry of reservations ?? await liveReservations(root)) {
    if (entry.unit_id === item.id || !reservationOverlaps(entry, writeSet)) continue;
    mixed ??= item.kind === "code" && delivered(item, await readRun(root, item.id));
    if (mixed && entry.holder === null && await siblings({ id: entry.unit_id, kind: entry.kind }, item)) continue;
    return entry;
  }
  return null;
}

/** Las units que el subagente `agentId` trabaja con un claim de escritura ligado a él. */
async function agentUnits(root, agentId) {
  if (!agentId) return [];
  const bound = (await liveUnitClaims(root)).filter((claim) => claim.agent_id === agentId);
  if (!bound.length) return [];
  const items = new Map((await listWorkItems(root)).map((item) => [item.id, item]));
  const ids = new Set(bound.filter((claim) => items.has(claim.work_item_id) && claimWrites(claim, items.get(claim.work_item_id)))
    .map((claim) => claim.work_item_id));
  return [...ids].map((id) => items.get(id));
}

/**
 * Las units de una fase `exploracion` que trabaja el agente (E2, 18.0.0): un
 * explorador es de sólo lectura y no escribe fuera de `.Nilo/`. La fase la dice
 * el árbol de su initiative, no el texto de la unit.
 */
async function explorerUnits(root, agentId) {
  if (!agentId) return [];
  const found = [];
  for (const claim of (await liveUnitClaims(root)).filter((entry) => entry.agent_id === agentId)) {
    const location = await unitLocation(root, claim.work_item_id);
    const tree = location ? (await readInitiativeTree(root, location.initiative_id))?.tree : null;
    if (tree && locateUnitInTree(tree, claim.work_item_id)?.phase.kind === "exploracion") found.push(claim.work_item_id);
  }
  return found;
}

const holderOf = (reservation) => (reservation.holder
  ? `${reservation.holder.owner}${reservation.holder.agent_id ? t` (agente ${reservation.holder.agent_id})` : ""}, ${reservation.holder.role}`
  : t`nadie ahora: está ${reservation.status} con su entrega en el árbol`);

/** Suma `path` a las extensiones de la unit, con quién y cuándo. Idempotente por ruta. */
async function extendReservation(root, unitId, path, { agentId, claimId = null, owner = null }) {
  const paths = harnessPaths(root);
  return withLock(paths.locks, "reservations", async () => {
    const file = reservationFile(root, unitId);
    const document = await readJson(file).catch(() => null) ?? { schema_version: "1.0.0", unit_id: unitId, extensions: [] };
    if (!document.extensions.some((entry) => entry.path === path)) {
      document.extensions.push({ path, at: new Date().toISOString(), agent_id: agentId, owner, claim_id: claimId });
      await mkdir(paths.reservations, { recursive: true });
      await writeJsonAtomic(file, document);
      forgetScopedText(file);
    }
    return document;
  });
}

/**
 * Lo que una entrega dice que cambió fuera de su reserva (AM1, 1.8.2) entra en ella, o la entrega se rechaza. El hook suma lo
 * que se edita con las herramientas del host; lo cambiado desde la terminal no pasa por él, y hasta 1.8.1 se perdía sin aviso:
 * ni se medía, ni se probaba, ni se guardaba. Cada ruta pasa por la misma decisión que una edición, y si una no puede
 * entrar no se escribe nada. Lo que no cambió no es de la entrega: se devuelve para decirlo.
 */
export async function reserveDeclared(root, unitId, { writePaths, declared, base, excluded = [], untrackedBase = {}, agentId = null }) {
  const reservation = await unitReservation(root, unitId, writePaths);
  const outside = [...new Set(declared)].filter((path) => !path.startsWith(".Nilo/") && !reservationCovers(reservation, path));
  if (!outside.length) return [];
  const { paths } = await reservedChanges(root, { patterns: outside }, base, { excluded, untrackedBase });
  const refused = [];
  for (const path of paths) {
    const verdict = await writeDecision(root, path, { agentId, unitId });
    if (verdict.decision === "deny") refused.push(`${path}: ${verdict.reason}`);
  }
  if (refused.length) {
    throw new Error(t`CODE-DELIVERY-PATH-REFUSED: la entrega de ${unitId} dice que cambió lo que no puede llevarse, y no se registró nada:\n${refused.map((line) => `  - ${line}`).join("\n")}\nDeja esas rutas como estaban o, si el cambio no es tuyo, quítalas de la entrega`);
  }
  for (const path of paths) await extendReservation(root, unitId, path, { agentId, owner: agentId });
  return outside.filter((path) => !paths.includes(path));
}

/**
 * El motivo de cada extensión que entra en el candidato, de la entrega que la
 * lleva (`provided`: `[{ path, reason }]`). La entrega dice por qué tocó cada
 * ruta fuera de su write-set y el auditor lo juzga; una extensión del candidato
 * sin motivo rechaza la entrega sin escribir nada. Una que ya lo tiene lo
 * conserva, y una que la entrega no lleva (devuelta a su contenido en la base)
 * no lo necesita.
 */
export async function explainExtensions(root, unitId, candidatePaths, provided = [], { agentId = null } = {}) {
  const paths = harnessPaths(root);
  return withLock(paths.locks, "reservations", async () => {
    const file = reservationFile(root, unitId);
    const document = await readJson(file).catch(() => null);
    const pending = (document?.extensions ?? []).filter((entry) => candidatePaths.includes(entry.path) && !entry.reason);
    if (!pending.length) return document?.extensions ?? [];
    const reasons = new Map(provided.map((entry) => [entry.path, entry.reason]));
    const missing = pending.filter((entry) => !reasons.has(entry.path)).map((entry) => entry.path);
    if (missing.length) {
      throw new Error(t(p`CODE-DELIVERY-EXTENSION-REASON-REQUIRED: la entrega toca fuera del write-set de ${unitId} sin decir por qué: `,
        p`${missing.join(", ")}; añade a la entrega extensions: [{ "path": "...", "reason": "..." }] con cada una`));
    }
    const at = new Date().toISOString();
    for (const entry of pending) Object.assign(entry, { reason: reasons.get(entry.path), reason_at: at, reason_by: agentId });
    await writeJsonAtomic(file, document);
    return document.extensions;
  });
}

/** Devuelve a la unit las extensiones que tenía cuando su agente hizo una pausa (DG2, 1.8.2). */
export async function restoreExtensions(root, unitId, extensions) {
  if (!extensions.length) return;
  const paths = harnessPaths(root);
  await withLock(paths.locks, "reservations", async () => {
    const file = reservationFile(root, unitId);
    const document = await readJson(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; }) ?? { schema_version: "1.0.0", unit_id: unitId, extensions: [] };
    const known = new Set(document.extensions.map((entry) => entry.path));
    document.extensions.push(...extensions.filter((entry) => !known.has(entry.path)));
    await mkdir(paths.reservations, { recursive: true });
    await writeJsonAtomic(file, document);
    forgetScopedText(file);
  });
}

/** Suelta la reserva de una unit: sus extensiones dejan de ser suyas. Lo usan el cierre y el abandono sin entrega (L3). */
export async function dropReservation(root, unitId) {
  const paths = harnessPaths(root);
  return withLock(paths.locks, "reservations", async () => {
    const file = reservationFile(root, unitId);
    if (!(await exists(file))) return false;
    await rm(file, { force: true });
    forgetScopedText(file);
    return true;
  });
}

/**
 * El veredicto del gate de escritura sobre `relativePath` para el agente
 * `agentId` (el `agent_id` del hook, que sólo existe dentro de un subagente), y,
 * con `record`, su registro: la extensión de la reserva.
 *
 * El write-set es una reserva, no una jaula (L1, 9.0.0). Quien trabaja una unit
 * escribe en su reserva y, fuera de toda reserva viva, también: la ruta se suma
 * a la suya y el auditor la juzga con la entrega. Lo que otro tiene reservado se
 * deniega con su dueño, y sin unit propia (el orchestrator) se escribe sólo
 * fuera de las reservas vivas. Hasta 8.1.0 el gate no sabía quién escribía:
 * dejaba escribir si algún claim cubría la ruta y denegaba todo lo demás, y el
 * developer que descubría un fichero necesario quedaba parado hasta una enmienda.
 *
 * `unitId`: la unit para la que se decide, si se sabe (una entrega, AM1 1.8.2); si no, la que tiene el agente.
 */
export async function writeDecision(root, relativePath, { agentId = null, sessionId = null, record = false, tool = null, unitId = null } = {}) {
  if (!relativePath) return { decision: "deny", reason: t("no se pudo determinar la ruta a escribir: repite la edición con una ruta del proyecto") };
  // Quién escribe cada área de `.Nilo/` lo dice una sola tabla (I1, 21.1.0): lo
  // que redacta un agente se permite y lo que sólo cambia la CLI se deniega con
  // su comando. Se consulta con la ruta tal como llega, porque el perfil global
  // del propietario vive fuera del proyecto y su remedio no es el del límite del
  // repo, y otra vez relativa al proyecto.
  const given = String(relativePath).replaceAll("\\", "/");
  // La memoria de Claude es la del proyecto (ME1, 1.8.2): una nota que guarda con sus herramientas se comprueba con su
  // contenido, también si va a la carpeta que usaba antes. Sin la entrada de la herramienta (Codex), decide la tabla.
  const note = tool ? await providerMemoryDecision(root, given, tool, { record }) : null;
  if (note) return note;
  const early = harnessArea(given, root);
  if (early?.writer === "cli") return areaDecision(early, given);
  // Fuera del proyecto no hay reserva que valga (L2, 11.0.0): la ruta de otro
  // repo llega absoluta o con `..`, y antes caía en «sin reserva viva» y se
  // permitía, o se sumaba a la reserva del developer. Se decide antes que las reservas.
  const outside = await writeOutsideProblem(root, t("la escritura"), [relativePath]);
  if (outside) return { decision: "deny", reason: outside };
  const path = posix.normalize(projectRelative(root, relativePath));
  const area = harnessArea(path, root);
  // Un explorador sólo escribe lo que redacta un agente en `.Nilo/`: evidencia y hallazgos (E2, 18.0.0).
  const exploring = await explorerUnits(root, agentId);
  if (exploring.length && !area) {
    return { decision: "deny", unit: exploring[0], reason: t(p`${exploring.join(", ")} es de la fase de exploración, que es de sólo lectura: no escribe fuera de .Nilo/. `,
      "Lo que encuentres va como hallazgo (nilo explore:finding --from FILE, con el fichero en .Nilo/exploration/drafts/), y lo que haya que cambiar lo autoriza el propietario en el Human-Gate") };
  }
  // Una consulta (SES1, 1.4.0) escribe como un explorador: sólo lo que redacta un agente en `.Nilo/`.
  if (sessionId && !area && (await sessionPurpose(root, sessionId)).purpose === "consult") {
    return { decision: "deny", reason: t("esta sesión es de consulta: no escribe fuera de .Nilo/. Lo que encuentres puede quedar en una nota ",
      p`(nilo note:add); para cambiarlo, el propietario lo vuelve trabajo con nilo session:purpose work --session-id ${sessionId} [--stream FRENTE]`) };
  }
  // El estado del arnés no es producto: no se reserva, lo decide su área.
  if (area) return areaDecision(area, path);
  // Los ajustes, permisos y hooks que vigilan a los agentes (PX2, 1.8.0): sólo los edita la sesión principal.
  if (agentId && isHostProtection(path)) {
    return { decision: "deny", reason: t(p`AGENT-PROTECTION: ${path} dice qué puede hacer un agente en este proyecto (permisos y hooks del anfitrión o de Git), y ningún agente cambia sus propias protecciones. `,
      "Si tu tarea lo necesita, dilo en tu entrega: lo hace la sesión del propietario") };
  }
  if (record && isHostProtection(path)) await noteSessionEdit(root, path, sessionId);
  if (path.startsWith(".claude/")) return { decision: "allow", reason: t("configuración del host") };

  const units = unitId ? [(await getWorkItem(root, unitId)).item] : await agentUnits(root, agentId);
  // Lo que protege un contrato de arquitectura (A4, 22.8.0): la configuración de su herramienta y su registro. Sólo lo
  // escribe una unit de su adopción o migración, de cualquier rol; tampoco el orchestrator por su cuenta.
  const guarded = protectedHits(await listArchitectureContracts(root), path);
  if (guarded.length) {
    const initiatives = await Promise.all(units.map(async (unit) => (await unitLocation(root, unit.id))?.initiative_id ?? null));
    const blocked = guarded.find(({ contract }) => !initiatives.some((initiativeId) => protectedWriter(contract, { initiativeId })));
    if (blocked) {
      return { decision: "deny", reason: t(p`${path} lo protege el contrato de arquitectura de la app ${blocked.contract.app}, que eligió el propietario `,
        p`(${blocked.contract.architecture}): sólo lo cambia la unit de su adopción o de su migración. Si la tarea lo necesita, escálala; no se resuelve editándolo`) };
    }
  }
  // La misma clasificación que work:add/update, también al extender la reserva.
  // Con varias units se conserva la autoridad visual de una UI/UX; sin ella,
  // tomar otro claim no permite eludir las señales de las units no visuales.
  const nonvisual = units.filter((entry) => entry.visual === false);
  const unit = units.length === 1 ? units[0]
    : units.find((entry) => entry.assigned_role === UI_ROLE && entry.visual !== false) ?? nonvisual[0] ?? {};
  const ui = await uiPathsProblem(root, unit, unit.visual === false ? [...nonvisual.flatMap(unitWritePaths), path] : [path]);
  if (ui) return { decision: "deny", reason: ui.message };
  const reservations = await liveReservations(root);
  const mine = units.map((unit) => unit.id);
  const own = mine.length === 1 ? reservations.find((entry) => entry.unit_id === mine[0]) ?? null : null;
  if (own && reservationCovers(own, path)) {
    if (own.forbidden_paths.some((pattern) => pathMatchesPattern(path, pattern))) {
      return { decision: "deny", unit: own.unit_id, reason: t`${path} está en forbidden_paths de ${own.unit_id}: su contrato lo prohíbe` };
    }
    return { decision: "allow", unit: own.unit_id, reason: t`dentro de la reserva de ${own.unit_id}` };
  }
  const other = reservations.find((entry) => entry.unit_id !== own?.unit_id && reservationCovers(entry, path));
  if (other) {
    return { decision: "deny", unit: other.unit_id,
      reason: t`${path} está en la reserva de ${other.unit_id} (${holderOf(other)}): espera a que se cierre o coordina con el planner` };
  }
  if (!own) {
    return { decision: "allow", reason: mine.length > 1
      ? t`${path} no está en ninguna reserva viva; ${agentId} trabaja varias units (${mine.join(", ")}) y no se extiende ninguna`
      : t`${path} no está en ninguna reserva viva: la escritura queda sin unit` };
  }
  if (own.forbidden_paths.some((pattern) => pathMatchesPattern(path, pattern))) {
    return { decision: "deny", unit: own.unit_id, reason: t`${path} está en forbidden_paths de ${own.unit_id}: su contrato lo prohíbe` };
  }
  if (record) await extendReservation(root, own.unit_id, path, { agentId, claimId: own.holder?.claim_id, owner: own.holder?.owner });
  return { decision: "allow", unit: own.unit_id, extension: true,
    reason: t`${path} no está en ninguna reserva viva: se suma a la reserva de ${own.unit_id}; di en tu entrega por qué lo tocaste` };
}

/** Los repos de la reserva, o de `paths`, de los que `base` no sabe nada (RN1, 1.8.2): uno con todo ya guardado no aparece en `paths`. */
export const reservedWithoutBefore = (scm, reservation, base, paths) => scm.withoutBefore(base)
  .filter((prefix) => reservationCovers(reservation, `${prefix}/x`) || paths.some((path) => path.startsWith(`${prefix}/`)));

/**
 * Lo que la unit cambió frente a `base`, la base de su candidato: lo que el árbol
 * tiene distinto de ese commit, lo haya commiteado o no, dentro de su reserva.
 * Devolver una ruta a su contenido en la base la saca del candidato (#65).
 * `uncommitted` es la parte que sigue sin commitear. Lo de `.Nilo/` es estado
 * del arnés, no candidato, y `excluded` son los documentos que la CLI leyó.
 * `without_before` son los repos de la reserva de los que la base no sabe nada
 * (RN1, 1.8.2): se miden desde su propia historia, y quien juzga tiene que saberlo.
 */
export async function reservedChanges(root, reservation, base = null, { excluded = [], untrackedBase = {} } = {}) {
  const skip = new Set(excluded);
  const own = (path) => !path.startsWith(".Nilo/") && !skip.has(path) && reservationCovers(reservation, path);
  const scm = scmFor(root);
  const head = await scm.headId();
  // Lo que ya estaba sin trackear al abrir el run y sigue igual no es de la entrega (R3, 20.1.0).
  const current = new Map(Object.keys(untrackedBase).map((path) => [path, scm.hashWorkingFile(path)]));
  const changed = (path) => !current.has(path) || current.get(path) !== untrackedBase[path];
  const paths = (await scm.changedSince(base ?? head)).filter((path) => own(path) && changed(path));
  // Borrar lo que estaba es cambiarlo, aunque git no lo vea: cuenta en la medida y no hay nada que congelar. Y cambiarlo,
  // también si un repo creado después ya lo guardó en su historia (RN1, 1.8.2).
  const listed = new Set(paths);
  const removed = [...current].filter(([path, hash]) => own(path) && !listed.has(path) && (hash === null || (changed(path) && !scm.isIgnored(path)))).map(([path]) => path);
  const uncommitted = base === head ? [...paths].sort() : (await scm.changedSince(head)).filter((path) => own(path) && changed(path)).sort();
  const unknown = reservedWithoutBefore(scm, reservation, base ?? head, paths);
  return { base: base ?? head, head, paths: [...new Set([...paths, ...removed])].sort(), uncommitted, ...(unknown.length ? { without_before: unknown } : {}) };
}

/**
 * Lo que la reserva tiene sin commitear al abrir el run, decidido junto (FE1,
 * 1.7.4). Git separa lo que conoce (cambios y borrados) de lo que no (los
 * ficheros nuevos), y mover un fichero es una cosa de cada: con algo de lo
 * primero hay trabajo a medias y las dos mitades son de la entrega. Si sólo hay
 * ficheros sueltos, son la base de lo que git no guarda (`untracked_base`, con
 * su hash) y `reservedChanges` descuenta lo que siga igual (R3, 20.1.0). Hasta
 * 1.7.3 lo nuevo se descontaba siempre, y de lo movido se commiteaba el borrado.
 *
 * `open_changes` es todo ello, para que el brief lo nombre. Con
 * `scm.provider: none` la instantánea ya trae lo nuevo y no hay base aparte.
 */
export async function openingBase(root, reservation) {
  const scm = scmFor(root);
  const own = (path) => !path.startsWith(".Nilo/") && reservationCovers(reservation, path);
  const loose = (await scm.untrackedPaths()).filter(own).sort();
  // Sin ningún commit (o sin repositorio) no hay nada que git conozca: abrir el ciclo no lo exige, medirlo sí.
  const head = await scm.headId();
  const known = head ? (await scm.changedSince(head)).filter((path) => own(path) && !loose.includes(path)).sort() : [];
  return { untracked_base: known.length ? {} : Object.fromEntries(loose.map((path) => [path, scm.hashWorkingFile(path)])),
    open_changes: [...known, ...loose].sort() };
}

/** Lo que cada reserva de `reservations` (por unit) sigue teniendo sin commitear: lo que un commit dejó fuera (FE1, 1.7.4). */
export async function leftOutside(root, reservations) {
  const scm = scmFor(root);
  const dirty = [...await scm.changedSince(await scm.headId()), ...scm.withheld()].filter((path) => !path.startsWith(".Nilo/")).sort();
  return new Map([...reservations].map(([unit, reservation]) => [unit, dirty.filter((path) => reservationCovers(reservation, path))]));
}
