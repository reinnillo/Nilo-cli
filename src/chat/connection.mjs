import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { t } from "#core/texts";
import { redactUntrustedText } from "#core/untrusted-text";
import { chatPaths } from "#chat/conversation";

/**
 * Los canales que el propietario conectó (CH4, 1.7.5), en `NILO_HOME/chat/channels/`:
 * `<canal>.json` guarda con qué se entra y quién manda, y cambia al conectar;
 * `<canal>.state.json`, por dónde va, y sólo lo escribe quien escucha. La carpeta es
 * sólo del usuario y el agente no la ve.
 */
const CHANNEL_ID = /^[a-z][a-z0-9-]{1,30}$/;

const directory = (env) => join(chatPaths(env).home, "channels");
const connectionPath = (id, env) => {
  if (!CHANNEL_ID.test(String(id))) throw new Error(t`CHAT-CHANNEL-UNKNOWN: ${JSON.stringify(id ?? null)} no es un canal`);
  return join(directory(env), `${id}.json`);
};
const statePath = (id, env) => connectionPath(id, env).replace(/\.json$/, ".state.json");

export async function readConnection(id, env = process.env) {
  const path = connectionPath(id, env);
  return (await exists(path)) ? readJson(path) : null;
}

export async function saveConnection(connection, env = process.env) {
  await mkdir(directory(env), { recursive: true, mode: 0o700 });
  const saved = { schema_version: "1.0.0", key: randomBytes(4).toString("hex"), ...connection };
  await writeJsonAtomic(connectionPath(connection.id, env), saved);
  return saved;
}

export async function removeConnection(id, env = process.env) {
  for (const path of [connectionPath(id, env), statePath(id, env)]) await rm(path, { force: true });
}

export async function listConnections(env = process.env) {
  const names = (await exists(directory(env))) ? (await readdir(directory(env))).filter((name) => name.endsWith(".json") && !name.endsWith(".state.json")) : [];
  return Promise.all(names.sort().map((name) => readJson(join(directory(env), name))));
}

const EMPTY = Object.freeze({ cursor: null, received_at: null, last_inbound_at: null, strangers: 0, handled: [], queue: [], asks: [], next_number: 11, conversations: {}, threads: {}, active: null, project: null, account: null });

export async function readChannelState(id, env = process.env) {
  const path = statePath(id, env);
  return { ...structuredClone(EMPTY), ...((await exists(path)) ? await readJson(path) : {}) };
}

export const saveChannelState = (id, state, env = process.env) => writeJsonAtomic(statePath(id, env), { schema_version: "1.0.0", ...state });

/** Quita de un texto lo que sirve para entrar en el canal, y cualquier otro secreto con forma conocida. */
export function withoutSecrets(text, connection) {
  const own = (connection?.secret ?? []).map((key) => connection.data?.[key]).filter((value) => typeof value === "string" && value.length >= 6);
  return redactUntrustedText(own.reduce((clean, value) => clean.replaceAll(value, "[REDACTED]").replaceAll(encodeURIComponent(value), "[REDACTED]"), String(text)));
}

/** Un error del canal, sin su secreto, con lo que dice cómo seguir. */
export const cleanError = (error, connection) => Object.assign(new Error(withoutSecrets(error?.message ?? error, connection)),
  Object.fromEntries(["code", "retryAfterMs", "permanent", "gone", "taken"].filter((key) => error?.[key] !== undefined).map((key) => [key, error[key]])));
