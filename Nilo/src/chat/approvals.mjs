import { randomBytes } from "node:crypto";
import { listConnections, withoutSecrets } from "#chat/connection";
import { appendMessage, readConversation, updateConversation } from "#chat/conversation";
import { destination, insideProject, judge, perform, shown, wellFormed } from "#chat/gate";
import { readChatProject, updateChatProject } from "#chat/projects";
import { unreadable } from "#chat/readable";
import { redactUntrustedText } from "#core/untrusted-text";

/**
 * Los permisos de una conversación (CH2, 1.7.5): la orden exacta que pidió el agente y
 * lo que el propietario decidió. Viven en ella, donde el agente no escribe.
 *
 * El agente espera nueve minutos, que es menos de lo que su herramienta deja correr a
 * una orden. Si el «sí» llega después, hasta doce horas, la orden se ejecuta y su
 * resultado abre el turno siguiente (`answerApproval`, en `#chat/turn`).
 */
export const WAIT_MS = 9 * 60_000;
export const APPROVAL_MS = 12 * 60 * 60_000;
const RESULT_CHARS = 6_000;

/** Los permisos que el propietario todavía puede contestar. */
export const pendingApprovals = (conversation, now = Date.now()) => (conversation.approvals ?? []).filter((approval) => approval.status === "pending" && Date.parse(approval.expires_at) > now);

/** Retira lo que esperaba respuesta y lo dice: el propietario escribió otra cosa o paró el trabajo. */
export function withdrawApprovals(conversation) {
  for (const approval of pendingApprovals(conversation)) {
    approval.status = "withdrawn";
    appendMessage(conversation, { role: "notice", kind: "withdrawn", approval: approval.id, text: `Ya no espero tu permiso para: ${approval.command}` });
  }
}

/** Fija el repositorio del proyecto antes de que el agente toque nada: consultar ése no pregunta. */
export async function pinRepository({ root, wall, env }) {
  const known = await readChatProject(root, env);
  if (known.repository) return known;
  const found = await destination({ verdict: { verb: "fetch", remote: null }, cwd: root, wall, env }).catch(() => ({}));
  return found.repository ? updateChatProject(root, (project) => { project.repository ??= found.repository; project.login ??= found.login; }, env) : known;
}

const no = (text) => ({ code: 1, stdout: "", stderr: `${text}\n` });

/** Quien atiende la puerta de un turno: juzga la orden, pregunta si hace falta y la corre. */
export function gatekeeper({ id, turnId, root, env, wall, waitMs = WAIT_MS, pollMs = 500, run = undefined }) {
  return async (asked, gone) => {
    if (!wellFormed(asked)) return no("Esa orden no se puede pedir desde el chat.");
    const verdict = judge(asked);
    if (verdict.refuse) return no(verdict.refuse);
    const cwd = await insideProject(root, asked.cwd, verdict.folder);
    if (!cwd) return no("Esa carpeta no es de este proyecto.");
    const to = await destination({ verdict, cwd, wall: wall(), env });
    if (to.refuse) return no(to.refuse);
    const order = { program: asked.program, args: verdict.args, cwd, repository: to.repository, login: to.login };
    const pinned = await readChatProject(root, env);
    if (verdict.reads && pinned.repository === to.repository && (pinned.login ?? null) === (to.login ?? null)) return perform({ order: { ...order, pinned: to.repository }, wall: wall(), env, run });
    const command = shown(order);
    // Por cualquiera de los canales por los que se le puede enseñar.
    const connections = await listConnections(env);
    const hidden = unreadable(command, (text) => connections.reduce(withoutSecrets, redactUntrustedText(text)));
    if (hidden) return no(hidden);
    const now = Date.now();
    const approval = { id: `P-${randomBytes(4).toString("hex")}`, status: "pending", title: verdict.title, command, order, waiting: turnId,
      details: [`${verdict.reads || verdict.verb === "fetch" || verdict.verb === "ls-remote" ? "De" : "En"} github.com/${to.repository}${to.login ? `, con la cuenta ${to.login}` : ""}.`,
        ...(to.hooks ? ["Este proyecto corre un programa suyo al subir (pre-push), con tu cuenta a la vista."] : [])],
      created_at: new Date(now).toISOString(), expires_at: new Date(now + APPROVAL_MS).toISOString() };
    await updateConversation(id, (conversation) => {
      // La misma orden pedida otra vez es el mismo permiso: el de antes ya no hace falta.
      for (const other of pendingApprovals(conversation)) if (other.command === command) other.status = "replaced";
      conversation.approvals = [...(conversation.approvals ?? []).slice(-49), approval];
      appendMessage(conversation, { role: "approval", approval: approval.id, title: approval.title, text: command, details: approval.details });
    }, env);
    const read = (conversation) => conversation.approvals.find((entry) => entry.id === approval.id)?.status ?? "withdrawn";
    let status = "pending";
    while (status === "pending" && !gone.aborted && Date.now() - now < waitMs) {
      await new Promise((done) => { setTimeout(done, pollMs); });
      status = read(await readConversation(id, env));
    }
    if (status === "pending") {
      status = await updateConversation(id, (conversation) => {
        const entry = conversation.approvals.find((item) => item.id === approval.id);
        if (entry?.status === "pending") { if (gone.aborted) entry.status = "withdrawn"; else entry.waiting = null; }
        return read(conversation);
      }, env);
    }
    if (status === "allowed") return runOrder({ order, wall: wall(), env, run });
    if (status === "pending") return { code: 75, stdout: "", stderr: "El propietario aún no contesta. La petición sigue en su chat: si la permite, Nilo ejecuta la orden y te llega el resultado. No la repitas; termina diciendo qué falta.\n" };
    return no(status === "denied" ? "El propietario no lo permite. No lo intentes de otra forma." : "El propietario escribió otra cosa en vez de permitirlo. No repitas la orden: termina y te llegará su mensaje.");
  };
}

/** Corre lo permitido si sigue yendo a donde el propietario leyó. */
export async function runOrder({ order, wall, env, run }) {
  const verdict = judge(order);
  const to = await destination({ verdict, cwd: order.cwd, wall, env });
  if (to.repository !== order.repository || (to.login ?? null) !== (order.login ?? null)) return no("El destino cambió después de pedir el permiso. Pídelo otra vez.");
  return perform({ order, wall, env, run });
}

/** Lo que el agente lee de una orden que se permitió cuando él ya había terminado. */
export const grantedPrompt = (approval, { code, stdout, stderr }) => ["El propietario permitió esta orden y Nilo ya la ejecutó; no la repitas.", `$ ${approval.command}`, `Código de salida: ${code}`,
  `${stdout}${stderr}`.trim().slice(-RESULT_CHARS), "Termina lo que quedó pendiente."].filter(Boolean).join("\n");
