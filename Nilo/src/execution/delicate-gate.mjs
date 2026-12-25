import { p, t } from "#core/texts";
import { redactUntrustedText } from "#core/untrusted-text";
import { CHAT_ENV } from "#autonomy/machine";
import { unattendedPublishing } from "#autonomy/unattended-store";
import { EXTERNAL_ENV } from "#agents/roles";
import { DELICATE_CLASSES, delicateAction } from "#governance/delicate-actions";
import { PROJECT_GATE } from "#work/human-gate";
import { spendAuthorization } from "#execution/authorized-command";

/**
 * Qué pasa con una orden delicada según quién la lanza (PX1, 1.8.0).
 *
 * Con el propietario delante, Claude Code se la pregunta en el momento. Codex sólo
 * sabe negar desde un hook, y en un turno de chat no hay ventana donde preguntar:
 * allí la pregunta va al Human-Gate con la orden exacta, y su sí vale para esa
 * orden, en esa carpeta y una vez. El run de un rol y lo desatendido no preguntan.
 */

const SCOPE = "delicate";
/** La orden como se enseña: entera, con cada secreto tapado palabra a palabra para no esconder lo que hace. */
const shown = (command) => command.replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]").split(/(\s+)/).map(redactUntrustedText).join("");

const spend = (root, action, cwd) => spendAuthorization(root, { scope: SCOPE, command: `${cwd}\n${action.command}`, header: () => t("Permiso"), order: shown(action.command),
  question: () => t`${DELICATE_CLASSES[action.class]}. ¿Autorizas esta orden, una sola vez?` });

/** `null` si la orden puede correr; si no, `{ decision: "ask" | "deny", reason }`. */
export async function delicateDecision(root, { host, command, cwd = root, env = process.env }) {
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
  const { authorized, question } = await spend(root, action, cwd);
  return authorized ? null : { decision: "deny", reason: t(p`DELICATE-ORDER: esta orden ${what} y espera el permiso del propietario (${question.id} de ${PROJECT_GATE}). Enséñale la orden exacta y pregúntaselo con \`nilo human-gate:list\`; `,
    "si dice que sí, repítela igual: el permiso vale una vez y no sirve para otra parecida. También puede lanzarla él.") };
}
