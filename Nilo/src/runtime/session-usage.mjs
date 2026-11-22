import { resolveProject } from "#core/paths";
import { updateSessionUsage } from "#runtime/transcript-usage";
import { recordUsage } from "#runtime/usage-ledger";

/**
 * El consumo de la sesión principal en el registro (F1, 22.1.0).
 *
 * Hasta 22.0.0 lo que gastaba la sesión del orchestrator sólo lo veía la
 * statusline. Aquí el hook `Stop` de cada anfitrión, al terminar cada turno,
 * deja su medición con `source: session`: una línea por turno con lo
 * acumulado, y el registro se queda con la última. Se mide en `Stop` y no en
 * cada repintado de la statusline para que el registro (que ella lee) no crezca
 * con cada respuesta.
 *
 * Cada anfitrión entrega su uso de una forma: el adaptador de cada uno vive en
 * `HOST_SESSION_USAGE`; ninguna rama por proveedor fuera de él.
 */

const HOST_SESSION_USAGE = Object.freeze({
  /** Claude Code: el transcript, sumado con el mismo estado incremental que la statusline. */
  claude: async (root, input) => {
    if (!input.transcript_path) return { unmeasured: "el hook Stop de Claude Code no dio transcript_path" };
    const usage = await updateSessionUsage(root, input.session_id, input.transcript_path);
    if (!usage?.tokens) return { unmeasured: `no se pudo leer el transcript ${input.transcript_path}` };
    return { tokens: usage.tokens, model: usage.model ?? null, turns: usage.responses?.length ?? null, started_at: usage.started_at ?? null };
  },
});

export const SESSION_USAGE_HOSTS = Object.freeze(Object.keys(HOST_SESSION_USAGE));

/** `nilo metrics:session:hook --host H`: la medición de la sesión que acaba de terminar un turno. La respuesta del hook es siempre vacía. */
export async function recordSessionUsage({ project = ".", host, input = {} } = {}) {
  const measure = HOST_SESSION_USAGE[host];
  if (!measure) throw new Error(`USAGE-HOST: ${JSON.stringify(host)} no es un anfitrión con medición de sesión (${SESSION_USAGE_HOSTS.join(", ")})`);
  if (typeof input.session_id !== "string" || !input.session_id) return { recorded: false, reason: "sin session_id" };
  const root = await resolveProject(project);
  const measured = await measure(root, input);
  const line = await recordUsage(root, { source: "session", provider: host, session_id: input.session_id, role: "orchestrator",
    model: measured.model ?? input.model ?? null, tokens: measured.tokens ?? null, unmeasured: measured.unmeasured ?? null,
    turns: measured.turns ?? null, started_at: measured.started_at ?? null });
  return { recorded: true, line };
}
