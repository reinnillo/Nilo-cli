import { join } from "node:path";
import { writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { agentPaths, readAgentSession } from "#agents/delegation-store";
import { liveLeases, releaseLease, takeLease } from "#agents/relay-state";
import { listHumanGates } from "#work/human-gate";
import { liveStreams } from "#work/work-plan";
import { pausedStreams } from "#work/stream-paused";

/**
 * Cada sesión atendida tiene un propósito (SES1, 1.4.0): trabajar la cola o
 * consultar. Hasta 1.3.0 Nilo daba por hecho que toda sesión era el
 * orchestrator que trabaja la cola: el hook le inyectaba `next` como orden, el
 * `Stop` la hacía seguir y le daba el lease de su initiative. Una segunda
 * sesión abierta para preguntar algo acababa trabajando el frente que otra
 * dejó a medias.
 *
 * - Una sesión atendida nueva empieza sin propósito y recibe un resumen, no un
 *   paso; `nilo session:purpose work|consult` lo fija y se puede cambiar.
 * - Sólo una sesión de trabajo recibe `next` como paso, la hace seguir el
 *   `Stop` y toma leases; con `--stream`, se ciñe a ese frente.
 * - Una consulta no recibe trabajo ni toma leases, no reclama units y el gate
 *   de escritura le aplica la regla del explorador.
 * - Las desatendidas son de trabajo. Una sesión que Nilo no abrió (sin
 *   registro) sigue como hasta ahora; una abierta antes de 1.4.0 sin propósito
 *   es de trabajo si ya trabajaba una initiative (su foco o un lease vivo).
 */

export const SESSION_PURPOSES = Object.freeze(["work", "consult"]);
export const PURPOSE_COMMAND = "nilo session:purpose work|consult --session-id ID [--stream FRENTE]";
const LABEL = { work: "trabajo", consult: "consulta" };

function purposeError(code, detail) {
  return Object.assign(new Error(`${code}: ${detail}`), { code });
}

/** El propósito de una sesión ya leída: `work`, `consult` o null (sin decidir). */
export async function purposeOf(root, session) {
  if (!session) return "work";
  if (session.unattended) return "work";
  if (Object.hasOwn(session, "purpose")) return session.purpose;
  if (session.initiative_id) return "work";
  return Object.values(await liveLeases(root)).some((lease) => lease.holder === session.session_id) ? "work" : null;
}

/** El propósito de la sesión `sessionId` y su registro (null si Nilo no la abrió). */
export async function sessionPurpose(root, sessionId) {
  const session = sessionId ? await readAgentSession(root, String(sessionId)) : null;
  return { purpose: await purposeOf(root, session), stream: session?.stream ?? null, session };
}

/** Una consulta no reclama: lo que lo intenta se niega y dice cómo volverla de trabajo. */
export async function assertWorkSession(root, sessionId) {
  if ((await sessionPurpose(root, sessionId)).purpose !== "consult") return;
  throw purposeError("SESSION-CONSULT", `esta sesión es de consulta y no reclama units: para trabajarlas, nilo session:purpose work --session-id ${sessionId} [--stream FRENTE]`);
}

/** El comando de shell que reclama una unit o un bloque: `nilo claim …`. */
export const CLAIM_COMMAND = /(^|[\s;&|(])nilo(\.cmd|\.mjs)?\s+claim(\s|$)/;

/** ¿Recibe trabajo esta sesión? Sin sesión (la CLI, la vista, wake) siempre. */
export async function worksTheQueue(root, sessionId) {
  return !sessionId || (await sessionPurpose(root, sessionId)).purpose === "work";
}

/**
 * Lo que una sesión que no trabaja la cola sabe del proyecto: los frentes en
 * curso con su avance y la sesión que trabaja cada uno, los que están en pausa
 * y las preguntas del Human-Gate. Sin propósito, cómo fijarlo.
 */
export async function sessionSummary(root, { sessionId, purpose }) {
  const leases = await liveLeases(root);
  const holders = (initiatives) => [...new Set(initiatives.map((initiative) => leases[initiative.id]?.holder).filter(Boolean))];
  // Sin leer el historial (N1): el resumen sale en cada turno de la sesión.
  const streams = (await liveStreams(root)).filter((stream) => !stream.paused && stream.progress.closed < stream.progress.total)
    .map((stream) => ({ id: stream.id, title: stream.title, progress: `${stream.progress.closed}/${stream.progress.total}`,
      worked_by: holders(stream.initiatives).map((holder) => (holder === sessionId ? "esta sesión" : holder)) }));
  const gates = await listHumanGates({ project: root });
  const paused = await pausedStreams(root);
  return {
    session_purpose: { state: purpose ?? "sin propósito", ...(purpose ? {} : { set: PURPOSE_COMMAND.replace("ID", sessionId) }),
      why: purpose === "consult"
        ? "Esta sesión es de consulta: no recibe trabajo, no toma frentes ni reclama units y sólo escribe lo que redacta un agente en .Nilo/ (las notas, con note:add). "
          + "Al terminar, ofrece al propietario: nada, una nota con lo investigado (note:add) o trabajo (session:purpose work y un frente nuevo "
          + "con lo investigado como origen; si va primero, stream:pause --all --except: nilo guide initiatives)."
        : "Esta sesión aún no dice a qué viene: con el primer mensaje del propietario, fija si trabaja la cola (work, con --stream si es un frente) o consulta (consult); si dudas, pregúntale." },
    summary: { streams, ...(paused.length ? { paused_streams: paused } : {}),
      ...(gates.pending ? { human_gate: { pending: gates.pending, command: "nilo human-gate:list" } } : {}) },
  };
}

/**
 * `nilo session:purpose work|consult --session-id ID [--stream FRENTE]`: fija
 * o cambia el propósito de una sesión atendida. Con `--stream`, la sesión de
 * trabajo toma el lease de cada initiative abierta del frente que no trabaje
 * otra; en consulta suelta los que tenga.
 */
export async function setSessionPurpose({ project = ".", sessionId, purpose, stream = null, env = process.env, now = new Date() } = {}) {
  if (!SESSION_PURPOSES.includes(purpose)) throw purposeError("SESSION-PURPOSE-INVALID", "di work (trabaja la cola) o consult (consulta)");
  if (stream && purpose !== "work") throw purposeError("SESSION-PURPOSE-INVALID", "--stream sólo acompaña a work");
  if (env[UNATTENDED_ENV]) throw purposeError("SESSION-PURPOSE-UNATTENDED", "una sesión desatendida es de trabajo: su propósito no cambia");
  const root = await resolveProject(project);
  const known = stream ? (await liveStreams(root)).find((entry) => entry.id === stream && !entry.legacy) : null;
  if (stream && !known) throw purposeError("SESSION-PURPOSE-STREAM", `no hay frente ${stream}; nilo stream:list da los que hay`);
  if (known?.paused) throw purposeError("SESSION-PURPOSE-STREAM", `${stream} está en pausa: el propietario lo retoma con nilo stream:resume --stream ${stream}`);
  const updated = await withLock(harnessPaths(root).locks, "control", async () => {
    const session = await readAgentSession(root, sessionId);
    if (!session) throw purposeError("SESSION-NOT-FOUND", `no hay sesión ${sessionId}: la abre el hook de SessionStart`);
    if (session.unattended) throw purposeError("SESSION-PURPOSE-UNATTENDED", "una sesión desatendida es de trabajo: su propósito no cambia");
    const { stream: _previous, ...rest } = session;
    const next = { ...rest, purpose, purpose_set_at: now.toISOString(), ...(stream ? { stream } : {}) };
    await writeJsonAtomic(join(agentPaths(root).sessions, `${session.session_id}.json`), next);
    return next;
  });
  const leases = { taken: [], held_by_others: [] };
  if (purpose === "consult") leases.released = await releaseLease(root, { holder: sessionId, now });
  for (const initiative of known?.initiatives.filter((entry) => entry.open) ?? []) {
    const taken = await takeLease(root, sessionId, { initiative: initiative.id, now });
    if (taken.held) leases.taken.push(initiative.id); else leases.held_by_others.push({ initiative: initiative.id, holder: taken.holder });
  }
  return { session_id: updated.session_id, purpose: LABEL[purpose], ...(stream ? { stream } : {}), leases,
    then: purpose === "work" ? "next ya te da el paso" : "lo que investigues puede quedar en una nota (note:add) o volverse trabajo con session:purpose work" };
}
