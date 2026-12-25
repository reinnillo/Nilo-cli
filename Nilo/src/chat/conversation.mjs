import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists } from "#core/paths";
import { machinePaths } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * Las conversaciones del propietario con Nilo (CH1, 1.7.5): lo que se habla desde
 * un chat, sea cual sea el canal.
 *
 * Una conversación es de la máquina, no de un proyecto: vive en
 * `NILO_HOME/chat/conversations/<id>/conversation.json`, donde un agente no
 * escribe. Lleva el proyecto (no cambia: la memoria de la conversación es la
 * sesión de la CLI, que es de su carpeta), el proveedor, la cuenta, la sesión del
 * proveedor, los mensajes y el turno en marcha.
 *
 * - Cada mensaje tiene un número (`seq`) que sólo crece: un canal pide lo que hay
 *   después del último que enseñó.
 * - `role`: `user` (el propietario), `agent` (lo que dice), `step` (lo que hace) y
 *   `notice` (lo que dice Nilo). Uno del propietario sin `turn` aún no lo recibió
 *   ningún agente.
 * - Un mensaje repetido, por su `key`, no se guarda dos veces.
 */

const CONVERSATION_ID = /^chat-[a-z0-9]+-[a-f0-9]+$/;
/** Las claves de mensajes ya recibidos que se recuerdan: un canal repite lo último, no lo de hace un mes. */
const SEEN_KEYS = 200;
const TITLE_CHARS = 60;
/** Más que los 30 segundos que tarda en caducar el candado de quien murió escribiendo: con menos, el mensaje que llega entonces se perdería. */
const WRITE_WAIT_MS = 35_000;

export const chatPaths = (env = process.env) => {
  const home = join(machinePaths(env).home, "chat");
  return { home, conversations: join(home, "conversations"), locks: join(home, "locks") };
};

export function conversationDirectory(id, env = process.env) {
  if (!CONVERSATION_ID.test(String(id))) throw new Error(t`CHAT-CONVERSATION-UNKNOWN: ${JSON.stringify(id ?? null)} no es una conversación (chat-…)`);
  return join(chatPaths(env).conversations, id);
}

const conversationPath = (id, env) => join(conversationDirectory(id, env), "conversation.json");

export async function readConversation(id, env = process.env) {
  const path = conversationPath(id, env);
  if (!(await exists(path))) throw new Error(t`CHAT-CONVERSATION-UNKNOWN: no hay conversación ${id} en esta máquina`);
  return readJson(path);
}

/** Todas, de la última que tuvo movimiento a la más antigua. Una ilegible no esconde a las demás. */
export async function listConversations(env = process.env) {
  const { conversations } = chatPaths(env);
  const names = (await exists(conversations)) ? (await readdir(conversations)).filter((name) => CONVERSATION_ID.test(name)) : [];
  const read = await Promise.all(names.map((id) => readConversation(id, env).catch(() => null)));
  return read.filter(Boolean).sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)));
}

export async function createConversation({ project, provider, account, channel = null, session = null, env = process.env, now = new Date() }) {
  const at = now.toISOString();
  const conversation = { schema_version: "1.0.0", id: `chat-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`, title: null, project, provider, account,
    // La sesión del proveedor, y si ya existe en él: la de un turno que falló después de crearla se retoma.
    // `adopted`: empezó en la terminal, y se sigue ésa (`same`) o una copia suya (`copy`) hasta que la CLI le da su código (TQ2, 1.8.0).
    provider_session: session?.id ?? null, session_started: Boolean(session), ...(session ? { adopted: session.copy ? "copy" : "same" } : {}), ...(channel ? { channel } : {}),
    messages: [], last_seq: 0, seen: [], turn: null, created_at: at, updated_at: at };
  await writeJsonAtomic(conversationPath(conversation.id, env), conversation);
  return conversation;
}

/**
 * El único que escribe una conversación: la lee, la cambia y la guarda de golpe con
 * su candado. Lo que devuelve `change` es lo que recibe quien llama; sin nada, la
 * conversación.
 */
export function updateConversation(id, change, env = process.env, now = new Date()) {
  return withLock(chatPaths(env).locks, id, async () => {
    const conversation = await readConversation(id, env);
    const result = await change(conversation);
    conversation.updated_at = now.toISOString();
    await writeJsonAtomic(conversationPath(id, env), conversation);
    return result === undefined ? conversation : result;
  }, { timeoutMs: WRITE_WAIT_MS });
}

/** Añade un mensaje a una conversación ya leída (dentro de `updateConversation`) y lo devuelve con su número. */
export function appendMessage(conversation, message, now = new Date()) {
  const entry = { seq: conversation.last_seq + 1, at: now.toISOString(), ...message };
  conversation.last_seq = entry.seq;
  conversation.messages.push(entry);
  return entry;
}

/** Guarda lo que dice el propietario, una sola vez por clave. Devuelve el mensaje, o null si ya había llegado. */
export function receiveMessage(conversation, { text, key = null, ...extra }, now = new Date()) {
  if (key !== null && conversation.seen.includes(key)) return null;
  if (key !== null) conversation.seen = [...conversation.seen, key].slice(-SEEN_KEYS);
  conversation.title ??= String(text).replace(/\s+/g, " ").trim().slice(0, TITLE_CHARS) || null;
  return appendMessage(conversation, { role: "user", text, ...(key !== null ? { key } : {}), ...extra }, now);
}

/** Los mensajes del propietario que ningún turno ha recibido todavía. */
export const pendingMessages = (conversation) => conversation.messages.filter((message) => message.role === "user" && !message.turn && !message.withdrawn);

/** Lo que hay después del último mensaje que un canal enseñó. */
export const messagesSince = (conversation, seq = 0) => conversation.messages.filter((message) => message.seq > seq);

/** Borra una conversación de esta máquina. Lo que el agente hizo en el proyecto y el historial de su CLI no se tocan. */
export async function removeConversation(id, env = process.env) {
  await rm(conversationDirectory(id, env), { recursive: true, force: true });
}
