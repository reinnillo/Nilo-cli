import { join } from "node:path";
import { canonicalJson, readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { safeSessionName } from "#core/session-key";
import { VERSION } from "#core/version";
import { changedInput, trackInputs } from "#core/operation-inputs";
import { contextVerdict } from "#agents/session-context";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { measureNextSession, nextDecision, noNextEffects } from "#work/next";

/**
 * Reutilizar la decisión de `next` cuando nada de lo que lee cambió (RD3, 1.6.0).
 *
 * El hook de contexto lanza `nilo next` en cada mensaje y en cada subagente que
 * vuelve. Hasta 1.5.0 saber que nada había cambiado costaba lo mismo que
 * decidirlo todo (más de 13 s de CPU en un proyecto real, con el hook esperando
 * 10): las huellas por sección se comparaban después de calcular. La decisión es
 * una función de lo que lee —los almacenes de `.Nilo/`, lo que mira del árbol y
 * de cada repo, la última medida de lo sin dueño— y del reloj. Este módulo
 * guarda esas entradas con su firma (`#core/operation-inputs`) junto a la
 * decisión, y la llamada siguiente sólo comprueba las firmas.
 *
 * La decisión se repite si:
 * - cambió cualquier entrada que leyó, o su listado, o apareció lo que buscó y no estaba;
 * - venció algo que decidió el reloj (un claim, un lease, un latido, una pausa): `valid_until`;
 * - pasó `NEXT_REUSE_MAX_MS` desde que se decidió: las cadencias de horas o días
 *   (mantenimiento, avisos de caducidad) no anotan su vencimiento, y así se
 *   reflejan con ese retraso como mucho;
 * - es otra sesión, otro agente, otro ámbito, otra versión de Nilo;
 * - la decisión tuvo efectos (avisos que marcar, cortes que persistir) o lanzó un proceso.
 *
 * La sección `session` (el contexto medido de la sesión) cambia en cada turno y
 * sólo depende de los datos de la sesión: se mide aparte cada vez.
 */

/** Lo más que se reutiliza una decisión: el retraso máximo de lo que depende del reloj sin anotar su vencimiento. */
export const NEXT_REUSE_MAX_MS = 10 * 60_000;

/** Donde vive la última decisión de una sesión; sin sesión no se reutiliza. */
export function nextReusePath(root, sessionId) {
  const name = safeSessionName(sessionId);
  return name ? join(harnessPaths(root).runtime, "next", `decision-${name}.json`) : null;
}

/** Lo que tiene que coincidir, además de las entradas, para reutilizar una decisión. */
const reuseKey = ({ sessionId = null, agentId = null, scope = null }) =>
  canonicalJson({ version: VERSION, session: sessionId, agent: agentId, scope, unattended: process.env[UNATTENDED_ENV] ?? null });

/** ¿No dejó la decisión nada que aplicar? Una con efectos cambia lo que lee al aplicarlos. */
const quiet = (effects) => Object.values(effects).every((value) => !value || (Array.isArray(value) && !value.length));

/**
 * La decisión de `next` para quien la entrega (`nilo next`): la guardada si
 * sigue valiendo, con la sección `session` de ahora y `reused` con cuándo se
 * decidió; si no, una nueva. `remember` guarda la nueva como efecto, después de
 * entregarla y de aplicar sus efectos. Una consulta con veredicto de escritura,
 * con medida en vivo de lo sin dueño o con tokens explícitos no se reutiliza.
 */
export async function reusableNextDecision(options = {}) {
  const root = await resolveProject(options.project ?? ".");
  const path = nextReusePath(root, options.sessionId);
  const fresh = options.writePath !== undefined || options.liveUnowned || options.unowned !== undefined || Number.isFinite(options.contextTokens);
  if (!path || fresh) return { ...await nextDecision(options), remember: async () => {} };
  const session = await measureNextSession(root, options);
  const key = reuseKey(options);
  const stored = await readJson(path).catch(() => null);
  if (stored?.key === key && Date.now() < stored.valid_until && Array.isArray(stored.inputs) && !changedInput(stored.inputs)) {
    return { payload: { ...stored.payload, session: contextVerdict(session), reused: { decided_at: stored.decided_at } },
      effects: noNextEffects(), remember: async () => {} };
  }
  const decidedAt = Date.now();
  const { result, inputs, deadline, reusable } = await trackInputs(() => nextDecision({ ...options, sessionContext: session }));
  const keep = reusable && quiet(result.effects);
  const { session: _session, ...payload } = result.payload;
  const record = { key, decided_at: new Date(decidedAt).toISOString(), valid_until: Math.min(deadline ?? Infinity, decidedAt + NEXT_REUSE_MAX_MS), inputs, payload };
  return { ...result, remember: async () => { if (keep) await writeJsonAtomic(path, record); } };
}
