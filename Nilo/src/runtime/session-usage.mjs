import { readFile } from "node:fs/promises";
import { readAgentSession } from "#agents/delegation-store";
import { resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { updateSessionUsage } from "#runtime/transcript-usage";
import { codexRateLimits, codexRolloutUsage, exhaustedUntil } from "#runtime/usage-formats";
import { recordUsage } from "#runtime/usage-ledger";
import { recordReads, transcriptReads } from "#runtime/transcript-reads";
import { recordTranscriptTiming } from "#runtime/transcript-timing";
import { recordAccountLimits } from "#runtime/account-limits";
import { sessionAccount } from "#autonomy/machine";
import { recordSessionLimit } from "#agents/session-limit";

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
    if (!input.transcript_path) return { unmeasured: t("el hook Stop de Claude Code no dio transcript_path") };
    const usage = await updateSessionUsage(root, input.session_id, input.transcript_path);
    if (!usage?.tokens) return { unmeasured: t`no se pudo leer el transcript ${input.transcript_path}` };
    return { tokens: usage.tokens, model: usage.model ?? null, turns: usage.responses?.length ?? null, started_at: usage.started_at ?? null,
      ...(usage.reads ? { reads: await recordReads(root, `session:${input.session_id}`, usage.reads) } : {}) };
  },
  /**
   * Codex (F3): su `Stop` no trae uso, pero nombra el transcript de la sesión
   * (`transcript_path`, contrastado en 0.159.0), cuyo último `token_count` lleva
   * lo acumulado. Es el fichero que el host entrega al hook: sólo se lee esa sesión.
   */
  codex: async (root, input, env) => {
    if (!input.transcript_path) return { unmeasured: t("el hook Stop de Codex no dio transcript_path: sin él no hay de dónde leer su uso") };
    const text = await readFile(input.transcript_path, "utf8").catch(() => null);
    if (text === null) return { unmeasured: t`no se pudo leer el transcript de Codex ${input.transcript_path}` };
    await recordTranscriptTiming(root, text, { provider: "codex", identity: input.session_id, path: input.transcript_path, session_id: input.session_id });
    // Codex no avisa de que el turno se cortó por el cupo: lo dicen las ventanas de su registro (MC3, 1.7.3).
    const limits = codexRateLimits(text);
    // Lo que queda de cupo (MC5, 1.7.3): no poder guardarlo no estropea la medición del turno.
    if (limits) await recordAccountLimits({ provider: "codex", account: await sessionAccount("codex", env), windows: limits.windows, source: "session-log" }, { env }).catch(() => null);
    const spent = exhaustedUntil(limits);
    if (spent) await recordSessionLimit(root, { provider: "codex", session_id: input.session_id, resets_at: spent }, { env });
    const reads = await recordReads(root, `session:${input.session_id}`, transcriptReads(text.split("\n"), { provider: "codex", root }));
    const usage = codexRolloutUsage(text);
    return usage ? { ...usage, reads } : { unmeasured: t("el transcript de Codex no trae ningún token_count: su formato no es el contrastado (0.159.0)") };
  },
});

export const SESSION_USAGE_HOSTS = Object.freeze(Object.keys(HOST_SESSION_USAGE));

/** `nilo metrics:session:hook --host H`: la medición de la sesión que acaba de terminar un turno. La respuesta del hook es siempre vacía. */
export async function recordSessionUsage({ project = ".", host, input = {}, env = process.env } = {}) {
  const measure = HOST_SESSION_USAGE[host];
  if (!measure) throw new Error(t`USAGE-HOST: ${JSON.stringify(host)} no es un anfitrión con medición de sesión (${SESSION_USAGE_HOSTS.join(", ")})`);
  if (typeof input.session_id !== "string" || !input.session_id) return { recorded: false, reason: t("sin session_id") };
  const root = await resolveProject(project);
  const measured = await measure(root, input, env);
  // El perfil y el esfuerzo de la sesión del orchestrator registrada (M0, 22.5.0). En Codex el modelo es el que informa
  // su transcript, y el esfuerzo de su sesión interactiva no lo fija Nilo: no se declara.
  const registered = await readAgentSession(root, input.session_id).catch(() => null);
  const line = await recordUsage(root, { source: "session", provider: host, account: await sessionAccount(host, env), session_id: input.session_id, role: "orchestrator",
    profile: registered?.role_profile?.profile ?? null, effort: host === "claude" ? registered?.role_profile?.thinking ?? null : null, executor: `${host}:session`,
    model: measured.model ?? input.model ?? null, tokens: measured.tokens ?? null, unmeasured: measured.unmeasured ?? null,
    turns: measured.turns ?? null, started_at: measured.started_at ?? null, ...(measured.reads ? { reads: measured.reads } : {}) });
  return { recorded: true, line };
}
