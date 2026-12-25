import { PROVIDER_IDS } from "#agents/roles";
import { projectAutonomy } from "#autonomy/activation";
import { listAccounts } from "#autonomy/accounts";
import { DEFAULT_ACCOUNT, machineProject, parseAccount, projectAccounts, projectInspection, readRegistry, sharedAccounts, wakeSwitch } from "#autonomy/machine";
import { pendingAppointments, resumeEnabled } from "#autonomy/resume-store";
import { CHANNELS } from "#chat/channels";
import { listConnections } from "#chat/connection";
import { isListening } from "#chat/listen";
import { noticeSettings } from "#chat/notices";
import { openChatProjects, projectName, readChatProject } from "#chat/projects";
import { platformLimit } from "#chat/wall";

/**
 * Cómo está lo que el propietario decide desde «Ajustes» (IW4, 1.8.0). Es de la
 * máquina y no sólo del proyecto (sus cuentas, sus otros proyectos), así que no
 * va en el modelo de la vista, que se exporta y se comparte: sólo lo recibe un
 * navegador autorizado. Sólo lee ficheros: no arranca ningún programa, y los
 * otros proyectos salen por su nombre, nunca por su ruta.
 */
export async function ownerSettings(root, { env = process.env, channels = CHANNELS } = {}) {
  const [autonomy, machine, inspection, resume, appointments, switched, connections, chat, open, notify, { accounts }, mine, registry, listening] = await Promise.all([
    projectAutonomy(root, { env }), machineProject(root, env), projectInspection(root, env), resumeEnabled(root, env), pendingAppointments(root, env), wakeSwitch(env),
    listConnections(env), readChatProject(root, env), openChatProjects(env), noticeSettings(env), listAccounts({ env }), projectAccounts(root, env), readRegistry(env), isListening(env)]);
  const known = [...new Set([root, ...open, ...accounts.flatMap((entry) => entry.projects)])];
  const others = (roots) => roots.filter((other) => other !== root).map((other) => projectName(other, known));
  const using = PROVIDER_IDS.map((provider) => mine.find((key) => parseAccount(key).provider === provider) ?? `${provider}:${DEFAULT_ACCOUNT}`);
  return {
    unattended: { registered: Boolean(machine), account: machine?.account ?? null, disabled: switched.disabled, active: autonomy.active, finished: autonomy.state === "completed",
      initiatives: autonomy.initiatives, inspection: inspection.enabled, resume, appointments: appointments.map(({ initiative, due_at }) => ({ initiative, due_at })) },
    chat: { channels: connections.map(({ id, identity, owner }) => ({ id, name: channels.find((channel) => channel.id === id)?.name ?? id, account: identity ?? null, owner: owner?.name ?? null })),
      // Un canal nuevo aparece aquí solo. El que avisa él necesita una puerta pública que Nilo aún no tiene.
      available: channels.filter((channel) => channel.capabilities.inbound === "poll" && !connections.some(({ id }) => id === channel.id)).map(({ id, name }) => ({ id, name })), listening, limit: platformLimit(),
      open: chat.open === true, secrets: chat.secrets === true, others: others(open), notify },
    accounts: accounts.map((entry) => ({ account: entry.account, connected: entry.credential !== null, session: entry.credential === "session", principal: entry.principal,
      here: using.includes(entry.account), projects: others(entry.projects), warning: entry.warning?.message ?? null })),
    share: sharedAccounts(registry),
  };
}
