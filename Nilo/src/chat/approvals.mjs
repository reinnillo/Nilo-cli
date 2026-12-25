import { randomBytes } from "node:crypto";
import { listConnections, withoutSecrets } from "#chat/connection";
import { appendMessage, readConversation, updateConversation } from "#chat/conversation";
import { destination, githubOrder, noAnswer as no, wellFormed } from "#chat/gate";
import { readChatProject, updateChatProject } from "#chat/projects";
import { deployOrder } from "#chat/deploy-order";
import { hostOrder } from "#chat/host-order";
import { unreadable } from "#chat/readable";
import { t, toAgent } from "#core/texts";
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
    appendMessage(conversation, { role: "notice", kind: "withdrawn", approval: approval.id, text: t`Ya no espero tu permiso para: ${approval.command}` });
  }
}

/** Fija el repositorio del proyecto antes de que el agente toque nada: consultar ése no pregunta. */
export async function pinRepository({ root, wall, env }) {
  const known = await readChatProject(root, env);
  if (known.repository) return known;
  const found = await destination({ verdict: { verb: "fetch", remote: null }, cwd: root, wall, env }).catch(() => ({}));
  return found.repository ? updateChatProject(root, (project) => { project.repository ??= found.repository; project.login ??= found.login; }, env) : known;
}

/**
 * Las clases de orden que se pueden pedir. Cada una dice, sin saber de permisos, de
 * conversaciones ni de canales:
 *
 * - `programs`: los que piden una así desde el encierro;
 * - `prepare(petición, contexto)`: `{ refuse }`, o la `order` que correría, su `command`
 *   tal como se enseña, su `title`, sus `details` y los `files` (`{ name, text }`) que
 *   también hay que leer; con `free`, corre sin preguntar;
 * - `run(order, contexto)`: vuelve a comprobar que es lo que se enseñó, y la corre;
 * - `report(resultado)`, si el propietario también lee cómo salió.
 *
 * El contexto es `{ id, root, env, wall }`; `signal`, que se aborta si él lo para, y
 * `run`, con lo que se llama a otra CLI, y `answerMs`, lo que se espera a que responda lo publicado.
 */
const KINDS = Object.freeze({ github: githubOrder, host: hostOrder, deploy: deployOrder });

/** Quien atiende la puerta de un turno: juzga la orden, pregunta si hace falta y la corre. */
export function gatekeeper({ id, turnId, root, env, wall, waitMs = WAIT_MS, pollMs = 500, run = undefined, answerMs = undefined }) {
  return async (asked, gone) => {
    const [kind, { prepare }] = Object.entries(KINDS).find(([, { programs }]) => programs.includes(asked?.program)) ?? [null, {}];
    if (!kind || !wellFormed(asked)) return no(t("Esa orden no se puede pedir desde el chat."));
    const context = { id, root, env, wall: wall(), run, signal: gone, answerMs };
    const asking = await prepare(asked, context);
    if (asking.refuse) return no(asking.refuse);
    const { command, title, details, files = [] } = asking;
    const order = { kind, ...asking.order };
    if (asking.free) return runOrder(order, context);
    // Por cualquiera de los canales por los que se le puede enseñar.
    const connections = await listConnections(env);
    const clean = (text) => connections.reduce(withoutSecrets, redactUntrustedText(text));
    const hidden = unreadable(command, clean) ?? unreadable(details.join("\n"), clean, t("Lo que acompaña a esa orden")) ?? files.map(({ name, text }) => unreadable(text, clean, t`El fichero ${name}`)).find(Boolean);
    if (hidden) return no(hidden);
    const now = Date.now();
    const approval = { id: `P-${randomBytes(4).toString("hex")}`, status: "pending", title, command, order, waiting: turnId, details,
      created_at: new Date(now).toISOString(), expires_at: new Date(now + APPROVAL_MS).toISOString() };
    await updateConversation(id, (conversation) => {
      // La misma orden pedida otra vez es el mismo permiso: el de antes ya no hace falta.
      for (const other of pendingApprovals(conversation)) if (other.command === command) other.status = "replaced";
      conversation.approvals = [...(conversation.approvals ?? []).slice(-49), approval];
      appendMessage(conversation, { role: "approval", approval: approval.id, title: approval.title, text: command, details, ...(files.length ? { files } : {}) });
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
    if (status === "allowed") return runOrder(order, { ...context, wall: wall() });
    if (status === "pending") return { code: 75, stdout: "", stderr: t("El propietario aún no contesta. La petición sigue en su chat: si la permite, Nilo ejecuta la orden y te llega el resultado. No la repitas; termina diciendo qué falta.\n") };
    return no(status === "denied" ? t("El propietario no lo permite. No lo intentes de otra forma.") : t("El propietario escribió otra cosa en vez de permitirlo. No repitas la orden: te llega su mensaje, o termina para recibirlo."));
  };
}

/** Corre lo permitido, si sigue siendo lo que el propietario leyó. */
export async function runOrder(order, context) {
  const { run, report } = KINDS[order.kind ?? "github"];
  const result = await run(order, context);
  if (report) await updateConversation(context.id, (conversation) => { appendMessage(conversation, { role: "notice", kind: "output", text: report(result) }); }, context.env);
  return result;
}

/** Lo que el agente lee de una orden que se permitió cuando él ya había terminado. */
export const grantedPrompt = (approval, { code, stdout, stderr }) => toAgent(() => [t("El propietario permitió esta orden y Nilo ya la ejecutó; no la repitas."), `$ ${approval.command}`, t`Código de salida: ${code}`,
  `${stdout}${stderr}`.trim().slice(-RESULT_CHARS), t("Termina lo que quedó pendiente.")].filter(Boolean).join("\n"));
