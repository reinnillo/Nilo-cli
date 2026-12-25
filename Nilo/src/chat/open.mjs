import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { readJson } from "#core/json";
import { resolveProject } from "#core/paths";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { openInteractive } from "#autonomy/accounts";
import { ACCOUNT_CREDENTIALS, UNATTENDED_ENV, accountEnvironment, parseAccount } from "#autonomy/machine";
import { appendMessage, listConversations, readConversation, updateConversation } from "#chat/conversation";
import { heldInTerminal, holdInTerminal, leaveTerminal, matchCodexSession } from "#chat/terminal";
import { accountLabel, turnAlive } from "#chat/turn";
import { locale, t } from "#core/texts";

/**
 * `nilo chat:open [ID]` (TQ1, 1.8.0): sigue en la terminal una conversación del chat,
 * en su carpeta y con su cuenta. Las CLIs no la enseñan en su lista, porque el chat la
 * abrió sin pantalla, pero la abren por su código.
 *
 * Una CLI recupera al retomar los permisos con que iba, y los del chat son amplios
 * porque allí está encerrada. Aquí no hay encierro: se abre con los de una sesión nueva.
 */
const LISTED = 9;
const MODES = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto"];

const failure = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

/** El modo con que Claude abriría una sesión nueva en esa carpeta. */
async function claudeMode(root, folder) {
  for (const path of [join(root, ".claude", "settings.local.json"), join(root, ".claude", "settings.json"), join(folder, "settings.json")]) {
    const mode = (await readJson(path).catch(() => null))?.permissions?.defaultMode;
    if (MODES.includes(mode)) return mode;
  }
  return "default";
}

/** Un ajuste de Codex, de los que van antes de cualquier sección. */
async function codexSetting(root, folder, name, values) {
  for (const path of [join(root, ".codex", "config.toml"), join(folder, "config.toml")]) {
    const top = (await readFile(path, "utf8").catch(() => "")).split(/^\s*\[/m)[0];
    const value = new RegExp(`^\\s*${name}\\s*=\\s*["']([\\w-]+)["']`, "m").exec(top)?.[1];
    if (values.includes(value)) return value;
  }
  return values[0];
}

/** La línea con que cada CLI sigue una sesión como si la abriera él. */
const RESUME = Object.freeze({
  claude: async (session, { root, folder }) => ["--resume", session, "--permission-mode", await claudeMode(root, folder)],
  codex: async (session, { root, folder }) => ["resume", session, "--sandbox", await codexSetting(root, folder, "sandbox_mode", ["workspace-write", "read-only", "danger-full-access"]),
    "--ask-for-approval", await codexSetting(root, folder, "approval_policy", ["on-request", "never"])],
});

const status = async (conversation, env) => (await heldInTerminal(conversation, env) ? "terminal" : await turnAlive(conversation, { env }) ? "working" : conversation.session_started ? "ready" : "empty");

/** Las conversaciones de un proyecto, de la última que se movió a la más antigua. */
export async function projectConversations(root, env) {
  const mine = (await listConversations(env)).filter((conversation) => conversation.project === root).slice(0, LISTED);
  return Promise.all(mine.map(async (conversation) => ({ id: conversation.id, title: conversation.title ?? t("sin título"), account: conversation.account, updated_at: conversation.updated_at, status: await status(conversation, env) })));
}

const STATUS = Object.freeze({ terminal: t("abierta en otra terminal"), working: t("trabajando ahora"), ready: "", empty: t("sin empezar") });
const described = ({ title, updated_at: at, account, status: state }) => [title, new Date(at).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" }), accountLabel(account), STATUS[state]].filter(Boolean).join(" · ");

/** Lo que se abre: la que dijo, por su código o por su número en la lista, o la que elija ahora. */
async function choose({ project, conversation, env, ui }) {
  if (conversation && !/^\d$/.test(conversation)) return conversation;
  const root = await resolveProject(project);
  const conversations = await projectConversations(root, env);
  if (!conversations.length) throw failure("CHAT-OPEN-NONE", t`en ${basename(root)} no hay ninguna conversación del chat`);
  if (!conversation && !ui) return { project: root, conversations };
  if (!conversation) {
    ui.say([{ title: t`Conversaciones del chat en ${basename(root)}` }, { list: conversations.map((entry, index) => `${index + 1}. ${described(entry)}`) }]);
    conversation = (await ui.ask(t("¿Cuál abro? Escribe su número, o Enter para dejarlo. "))).trim();
    if (!conversation) return { project: root, conversations, opened: null };
  }
  const chosen = conversations[Number(conversation) - 1];
  if (!chosen) throw failure("CHAT-OPEN-UNKNOWN", t`no hay ninguna con el número ${conversation}`);
  return chosen.id;
}

export async function openInTerminal({ project = ".", conversation = null, env = process.env, ui = null, interactive = openInteractive } = {}) {
  const run = env[UNATTENDED_ENV] ?? env.NILO_EXTERNAL_RUN;
  if (run) throw failure("CHAT-OWNER-ONLY", t`las conversaciones son del propietario y esto es un trabajo que lanzó Nilo (${run})`);
  const id = await choose({ project, conversation, env, ui });
  if (typeof id !== "string") return id;
  if (!ui) throw failure("CHAT-OPEN-TERMINAL", t("una conversación se abre desde tu terminal"));
  const { project: root, provider, account, provider_session: session, title, place = null } = await readConversation(id, env);
  if (place) throw failure("CHAT-OPEN-WSL", t("esa conversación trabaja dentro de WSL, y en esta terminal no está. Síguela en el chat"));
  const own = await accountEnvironment(provider, parseAccount(account).name, env);
  if (own.account !== parseAccount(account).name) throw failure("CHAT-OPEN-ACCOUNT", t`iba con la cuenta ${accountLabel(account)}, que ya no está en este equipo. Conéctala con nilo account:connect ${parseAccount(account).name}, o cambia de cuenta en el chat con /cuenta`);
  await updateConversation(id, async (current) => {
    if (await heldInTerminal(current, env)) throw failure("CHAT-OPEN-HELD", t("ya está abierta en otra terminal"));
    if (await turnAlive(current, { env })) throw failure("CHAT-TURN-RUNNING", t("está trabajando en lo que le pediste desde el chat. Espera a que termine, o páralo allí con /parar"));
    if (!current.session_started || !/^[\w-]+$/.test(String(session))) throw failure("CHAT-OPEN-EMPTY", t("todavía no hay nada que seguir: esa conversación no llegó a empezar"));
    await holdInTerminal(id, env);
  }, env);
  // Ctrl+C es de la CLI: a Nilo le llega también, y tiene que quedarse para devolver la conversación.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  let code = null;
  let opened = false;
  try {
    if (!await matchCodexSession({ project: root, provider, account, session }, env)) throw failure("CHAT-OPEN-GONE", t("Codex ya no guarda esa conversación en este equipo"));
    ui.say([{ text: t`Abro «${title ?? t("sin título")}». Mientras esté aquí, el chat espera; lo que hables no se verá allí, pero lo recordará.`, color: "dim" }]);
    const folder = own.env[ACCOUNT_CREDENTIALS[provider].folder] ?? join(env.HOME || homedir(), `.${provider}`);
    code = await interactive(EXTERNAL_AGENTS[provider].command, await RESUME[provider](session, { root, folder }), { env: own.env, cwd: root });
    if (code === null) throw failure("CHAT-OPEN-CLI", t`${EXTERNAL_AGENTS[provider].name} no está instalado en este equipo`);
    opened = true;
  } finally {
    process.off("SIGINT", ignore);
    await matchCodexSession({ project: root, provider, account, session }, env);
    if (opened) await updateConversation(id, (current) => { appendMessage(current, { role: "notice", kind: "terminal", text: t("La seguiste en la terminal. Ya puedes seguir desde aquí: recuerdo lo que hablamos allí.") }); }, env);
    await leaveTerminal(id, env);
  }
  return { opened: id, project: root, account, exit_code: code };
}
