import { p, t } from "#core/texts";
import { redactUntrustedText } from "#core/untrusted-text";
import { CHAT_ENV } from "#autonomy/machine";
import { unattendedPublishing } from "#autonomy/unattended-store";
import { EXTERNAL_ENV } from "#agents/roles";
import { DELICATE_CLASSES, delicateAction } from "#governance/delicate-actions";
import { PROJECT_GATE } from "#work/human-gate";
import { spendAuthorization } from "#execution/authorized-command";
import { askedOrder } from "#execution/asked-order";
import { codexAsks } from "#agents/codex-host";

/**
 * Qué pasa con una orden delicada según quién la lanza (PX1, 1.8.0).
 *
 * Con el propietario delante se la pregunta el programa en el momento: Claude Code
 * desde el hook, y Codex cambiándola por una de Nilo que lleva regla de preguntar
 * (CD2, 1.8.6; `#execution/asked-order`). Donde no puede (aprobación `never`, un
 * turno de chat, un Codex antiguo) la pregunta va al Human-Gate con la orden exacta,
 * y su sí vale para esa orden, en esa carpeta y una vez. El run de un rol y lo
 * desatendido no preguntan.
 */

const SCOPE = "delicate";
/** La orden como se enseña: entera, con cada secreto tapado palabra a palabra para no esconder lo que hace. */
const shown = (command) => command.replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]").split(/(\s+)/).map(redactUntrustedText).join("");

const spend = (root, action, cwd, { ask = true } = {}) => spendAuthorization(root, { ask, scope: SCOPE, command: `${cwd}\n${action.command}`, header: () => t("Permiso"), order: shown(action.command),
  question: () => t`${DELICATE_CLASSES[action.class]}. ¿Autorizas esta orden, una sola vez?` });

/** `null` si la orden puede correr; si no, `{ decision: "ask" | "deny", reason }`, o `{ decision: "rewrite", command }` con la que la pregunta. */
export async function delicateDecision(root, { host, command, cwd = root, input = {}, env = process.env }) {
  const action = delicateAction(command, { root, cwd });
  if (!action) return null;
  const { what } = action;
  if (action.class === "secrets") {
    return { decision: "deny", reason: t`DELICATE-SECRETS: esta orden ${what}, y ningún agente las lee. Trabaja con los nombres de las variables (.env.example) y pide al propietario que ponga los valores.` };
  }
  if (env[EXTERNAL_ENV]) {
    return { decision: "deny", reason: t`DELICATE-ORDER: esta orden ${what}, y eso no lo decide el run de un rol. Dilo en tu entrega, con la orden exacta, para que la sesión se lo pregunte al propietario.` };
  }
  if (await unattendedPublishing(root, { env })) {
    return { decision: "deny", reason: t`DELICATE-ORDER: esta orden ${what}, y no hay nadie delante que la autorice. Sigue con lo demás y déjala escrita, exacta, para cuando entre el propietario.` };
  }
  if (host === "claude" && !env[CHAT_ENV]) return { decision: "ask", reason: t`esta orden ${what}. Permítela sólo si es justo lo que quieres: ${shown(action.command)}` };
  if (host === "codex" && !env[CHAT_ENV] && await codexAsks(root, input)) {
    if ((await spend(root, action, cwd, { ask: false })).authorized) return null;
    const asked = await askedOrder(command, { shown: shown(command), cwd, sessionId: input.session_id ?? null, env });
    if (asked) return { decision: "rewrite", command: asked };
  }
  const { authorized, question } = await spend(root, action, cwd);
  return authorized ? null : { decision: "deny", reason: t(p`DELICATE-ORDER: esta orden ${what} y espera el permiso del propietario (${question.id} de ${PROJECT_GATE}). Enséñale la orden exacta y pregúntaselo con \`nilo human-gate:list\`; `,
    "si dice que sí, repítela igual: el permiso vale una vez y no sirve para otra parecida. También puede lanzarla él.") };
}
