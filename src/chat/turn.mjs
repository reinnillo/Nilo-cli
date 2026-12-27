import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { WINDOWS_BUSY, readJson, sha256, writeJsonAtomic, writeTextAtomic } from "#core/json";
import { fromHost, insideHost, placeOf } from "#core/host-paths";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { detachNilo, runCli, runEnding, runnerOf } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { superviseProcess } from "#core/processes";
import { STALE_AFTER_MS } from "#agents/external-runs";
import { parseStructured } from "#agents/external-failures";
import { freeAccounts, providerAccount, recordProviderEnding } from "#agents/external-providers";
import { recordPresence } from "#agents/relay-state";
import { stateSnapshot } from "#agents/relay";
import { CHAT_ENV, accountEnvironment, findAccount, parseAccount, ACCOUNT_CREDENTIALS } from "#autonomy/machine";
import { liveUnattended } from "#autonomy/unattended-store";
import { appendMessage, chatPaths, conversationDirectory, createConversation, listConversations, pendingMessages, readConversation, receiveMessage, updateConversation } from "#chat/conversation";
import { CHAT_LINES, CHAT_PROVIDERS, chatPermissions, parseLine } from "#chat/provider-lines";
import { gatekeeper, grantedPrompt, pendingApprovals, pinRepository, runOrder, withdrawApprovals } from "#chat/approvals";
import { openGate } from "#chat/gate";
import { readChatProject } from "#chat/projects";
import { heldInTerminal, matchCodexSession } from "#chat/terminal";
import { openWall, wallEnvironment } from "#chat/wall";
import { either, locale, t, toAgent } from "#core/texts";
import { PROJECT_DOCKER_NOTE } from "#execution/docker-access";
import { useProjectDocker } from "#execution/project-docker";
import { workInWsl } from "#chat/wsl";
import { checkProtection } from "#governance/host-protection";
import { joinUsage, outputUsage } from "#runtime/usage-formats";
import { readUsage, recordUsage } from "#runtime/usage-ledger";

/**
 * Un turno de chat (CH1, 1.7.5): un mensaje del propietario abre Claude o Codex en
 * su proyecto, con la cuenta de la conversación, y lo que va contando queda en ella.
 *
 * El turno es un proceso aparte (`nilo chat:turn`, con `detachNilo`), no un hijo de
 * quien escucha: reiniciar o actualizar al que escucha no lo corta. Late con
 * `superviseProcess`, como un run externo.
 *
 * En un proyecto trabaja un turno a la vez, y ninguno mientras haya una sesión
 * desatendida viva: el turno espera su sitio y lo dice. El mensaje cuenta como
 * presencia del propietario, así que `wake` no abre otra mientras tanto. Lo que
 * escribe durante un turno se recibe al terminar ése, en el mismo proceso.
 *
 * `conversation.json` lo cambia cualquiera con su candado. El latido va aparte, en un
 * fichero por turno que sólo escribe su proceso y que quita al terminar: así uno que
 * acaba no pisa el del que empieza.
 *
 * Lo que él escribe durante el turno le llega al agente al acabar el paso en marcha, si
 * su CLI lo admite (ML2, 1.8.0), y si no en cuanto termina. Se da por recibido cuando la
 * CLI lo confirma: lo que no llegó a leer sigue pendiente.
 *
 * En Linux trabaja encerrado en su proyecto (`#chat/wall`), y lo que sale de él pasa
 * por el propietario (`#chat/approvals`). En Windows, ese trabajo corre dentro de WSL
 * (`#chat/wsl`, que ahí llama a `workTurn`). Donde el encierro no arranca, sólo consulta.
 */

const BEAT_MS = 1_000;
const POLL_MS = 1_000;
/** Cada cuánto se escribe un latido que no trae nada nuevo: se mira cada segundo si hay que parar, pero no se escribe cada segundo. */
const PERSIST_MS = 10_000;
/** Lo que tarda como mucho en arrancar el proceso de un turno antes de darlo por perdido. */
const STARTING_MS = 60_000;
/** Cuánto se espera, ya terminado, a que la CLI empiece con lo último que se le mandó (ML2, 1.8.0). */
const UNREAD_MS = 60_000;
export const TURN_LIMIT_MS = 3 * 60 * 60_000;
const ERROR_CHARS = 600;
/** Lo que se repite de cada mensaje que queda guardado al parar. */
const KEPT_CHARS = 200;

const turnPath = (id, turnId, env) => join(conversationDirectory(id, env), `turn-${turnId}.json`);
const stopPath = (id, turnId, env) => join(conversationDirectory(id, env), `stop-${turnId}`);
const readTurn = async (id, turnId, env) => ((await exists(turnPath(id, turnId, env))) ? readJson(turnPath(id, turnId, env)).catch(() => null) : null);

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
const processGone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } };

/** ¿Sigue en marcha el turno de esta conversación? Lo dice su proceso; si no se puede preguntar, su latido. */
export async function turnAlive(conversation, { env = process.env, now = Date.now() } = {}) {
  if (!conversation.turn) return false;
  const record = await readTurn(conversation.id, conversation.turn.id, env);
  if (!record) return false;
  const age = now - Date.parse(record.heartbeat_at);
  if (!record.runner) return age < STARTING_MS;
  if (record.runner.host === hostname() && processGone(record.runner.pid)) return false;
  return age < STALE_AFTER_MS;
}

/** La cuenta escrita como la dice el propietario: `omar`, o `Claude` si es la de la CLI. */
export function accountLabel(account) {
  const { provider, name } = parseAccount(account);
  return name === "default" ? t`${EXTERNAL_AGENTS[provider].name} (la de la CLI)` : name;
}

/** La carpeta donde una cuenta guarda sus conversaciones: dos que comparten la suya pueden seguir la misma. */
async function sessionsFolder(account, env) {
  const { provider, name } = parseAccount(account);
  return (await accountEnvironment(provider, name, env)).env[ACCOUNT_CREDENTIALS[provider].folder] ?? null;
}

/** Abre una conversación en un proyecto: con la cuenta dada, o la que ese proyecto usa de `provider`. `session` sigue una que ya existe: `{ id, copy }`. */
export async function openConversation({ project, provider = "claude", account = null, channel = null, session = null, env = process.env, now = new Date() }) {
  const root = await resolveProject(project);
  if (account === null && !CHAT_PROVIDERS.includes(provider)) throw new Error(t`CHAT-PROVIDER: el chat habla con ${CHAT_PROVIDERS.join(t(" o "))}, no con ${provider}`);
  const chosen = account === null ? `${provider}:${await providerAccount(root, provider, { env })}` : (await findAccount(account, { env })).key;
  const own = parseAccount(chosen).provider;
  if (session && !await matchCodexSession({ project: root, provider: own, account: chosen, session: session.id }, env)) throw new Error(t("CHAT-SESSION-GONE: Codex ya no guarda esa sesión en este equipo"));
  return createConversation({ project: root, provider: own, account: chosen, channel, session, env, now });
}

/** Cambia la cuenta de una conversación empezada, si la nueva puede seguir su sesión. */
export async function changeAccount(id, name, { env = process.env } = {}) {
  const conversation = await readConversation(id, env);
  const { provider, key } = await findAccount(name, { provider: conversation.provider, env }).catch(async (error) => {
    // Existe, pero es del otro proveedor: decir que no hay ninguna sería falso.
    const other = await findAccount(name, { env }).catch(() => null);
    if (!other) throw error;
    throw new Error(t`CHAT-ACCOUNT-PROVIDER: una conversación no pasa de ${EXTERNAL_AGENTS[conversation.provider].name} a ${EXTERNAL_AGENTS[other.provider].name}: abre otra`);
  });
  if (conversation.session_started && await sessionsFolder(conversation.account, env) !== await sessionsFolder(key, env)) {
    throw new Error(t`CHAT-ACCOUNT-FOLDER: ${accountLabel(key)} guarda sus conversaciones aparte y no puede seguir ésta: abre otra con ella`);
  }
  return updateConversation(id, async (current) => {
    if (await turnAlive(current, { env })) throw new Error(t("CHAT-TURN-RUNNING: está trabajando; espera a que termine o páralo antes de cambiar de cuenta"));
    current.account = key;
    appendMessage(current, { role: "notice", kind: "account", text: t`Ahora con la cuenta ${accountLabel(key)} de ${EXTERNAL_AGENTS[provider].name}.` });
  }, env);
}

/** Lo que se dice de un turno cuyo proceso murió sin poder contarlo: nada sigue solo, y lo hablado no se pierde. */
function closeLostTurn(conversation) {
  appendMessage(conversation, { role: "notice", kind: "interrupted", text: t("El trabajo se cortó: el equipo se apagó o se cerró su proceso. Escribe para continuar donde quedó.") });
  conversation.last_turn = { id: conversation.turn.id, status: "INTERRUPTED", finished_at: new Date().toISOString() };
  conversation.turn = null;
}

/** Cierra los turnos que perdieron su proceso. Lo corre quien escucha: el turno que sigue vivo no se toca. */
export async function recoverTurns(env = process.env, { graceMs = PERSIST_MS * 1.5 } = {}) {
  const lost = [];
  for (const { id, turn } of await listConversations(env)) {
    if (!turn || await turnAlive({ id, turn }, { env })) continue;
    // Un equipo que vuelve de suspenderse trae latidos viejos de procesos vivos: se les da tiempo a latir.
    const record = await readTurn(id, turn.id, env);
    if (record?.runner?.host === hostname() && !processGone(record.runner.pid)) await pause(graceMs);
    const closed = await updateConversation(id, async (conversation) => {
      if (!conversation.turn || await turnAlive(conversation, { env })) return false;
      closeLostTurn(conversation);
      return true;
    }, env);
    if (closed) lost.push(id);
  }
  return lost;
}

/**
 * Recibe un mensaje del propietario. Se guarda antes de nada y una sola vez; si la
 * conversación no tiene un turno vivo, abre uno. Devuelve qué pasó con él:
 * `duplicate`, `queued` (lo recibirá el turno en marcha al terminar) o `started`.
 * Escribir otra cosa en vez de contestar un permiso lo retira.
 */
export async function sendMessage(id, { text, key = null, images = [], ...extra }, options = {}) {
  const prompt = String(text ?? "").trim() || (images.length ? t("Mira la imagen.") : "");
  if (!prompt) throw new Error(t("CHAT-MESSAGE-EMPTY: el mensaje está vacío"));
  return deliver(id, (conversation, now) => {
    const received = receiveMessage(conversation, { text: prompt, key, ...(images.length ? { images } : {}), ...extra }, now);
    if (!received) return { status: "duplicate" };
    withdrawApprovals(conversation);
    return { received };
  }, options);
}

/**
 * Lo que el propietario contesta a un permiso. Si el agente aún espera, sigue ahí
 * mismo (`answered`). Si ya terminó, un «sí» abre el turno que corre la orden y le da
 * el resultado. `gone`: ya no estaba pendiente.
 */
export function answerApproval(id, approvalId, allow, options = {}) {
  const { env = process.env } = options;
  return deliver(id, async (conversation, now) => {
    const approval = pendingApprovals(conversation).find((entry) => entry.id === approvalId);
    if (!approval) return { status: "gone" };
    const waiting = approval.waiting && approval.waiting === conversation.turn?.id && await turnAlive(conversation, { env });
    approval.status = allow ? "allowed" : "denied";
    approval.answered_at = now.toISOString();
    appendMessage(conversation, { role: "notice", kind: "approval", approval: approval.id, text: `${allow ? t("Permitiste") : t("No permitiste")}: ${approval.command}` });
    if (waiting || !allow) return { status: "answered" };
    return { received: receiveMessage(conversation, { text: t`Permitido: ${approval.command}`, granted: approval.id }, now) };
  }, options);
}

/** Guarda lo que `accept` recibe y abre el turno que lo atiende, si no hay uno vivo. */
async function deliver(id, accept, { env = process.env, detach = detachNilo, now = new Date() } = {}) {
  const turnId = `${id}-${randomBytes(3).toString("hex")}`;
  const outcome = await updateConversation(id, async (conversation) => {
    const { received, ...answered } = await accept(conversation, now);
    if (!received) return answered;
    if (await turnAlive(conversation, { env })) return { status: "queued", seq: received.seq, turn_id: conversation.turn.id, live: Boolean(CHAT_LINES[conversation.provider].live) && conversation.turn.status === "RUNNING" };
    if (conversation.turn) closeLostTurn(conversation);
    const at = new Date().toISOString();
    conversation.turn = { id: turnId, status: "QUEUED", started_at: at };
    await writeJsonAtomic(turnPath(id, turnId, env), { turn_id: turnId, heartbeat_at: at, runner: null });
    return { status: "started", seq: received.seq, turn_id: turnId };
  }, env, now);
  if (outcome.status !== "started") return outcome;
  try {
    await detach(["chat:turn", "--conversation", id], join(conversationDirectory(id, env), "turn.log"), env, { unit: `nilo-${turnId}` });
  } catch (error) {
    await updateConversation(id, (conversation) => { finish(conversation, turnId, "FAILED", t`No pude empezar a trabajar: ${error.message}`); }, env);
    await rm(turnPath(id, turnId, env), { force: true });
    throw new Error(t`CHAT-TURN-FAILED: el turno de ${id} no arrancó (${error.message})`);
  }
  return outcome;
}

/** Pide parar lo que hace una conversación, también si aún espera su sitio. Devuelve si había algo que parar. */
export async function stopTurn(id, { env = process.env } = {}) {
  const conversation = await readConversation(id, env);
  if (!(await turnAlive(conversation, { env }))) return { stopped: false };
  await writeTextAtomic(stopPath(id, conversation.turn.id, env), new Date().toISOString());
  return { stopped: true };
}

/** Cierra el turno dentro de la conversación, si sigue siendo el suyo: cómo terminó y lo que hay que decirle al propietario. */
function finish(conversation, turnId, status, notice = null, extra = {}) {
  if (conversation.turn?.id !== turnId) return;
  if (notice) appendMessage(conversation, { role: "notice", kind: "ending", text: notice, ...extra });
  conversation.last_turn = { id: turnId, status, finished_at: new Date().toISOString() };
  conversation.turn = null;
}

/** El candado de un proyecto, de la máquina entera: lo que trabaja en él desde un chat va de uno en uno. */
const projectLock = (root) => `project-${sha256(process.platform === "win32" ? root.toLowerCase() : root).slice(0, 16)}`;

/** Qué ocupa el proyecto, dicho para el propietario. */
async function occupant(root, id, env) {
  const other = (await listConversations(env)).find((entry) => entry.id !== id && entry.project === root && entry.turn?.status === "RUNNING");
  return { key: other?.id ?? "chat", text: other?.title ? t`Espero a que termine otra conversación de este proyecto: «${other.title}».` : t("Espero a que termine otro trabajo de este proyecto.") };
}

/**
 * Corre `operation` cuando el proyecto está libre y la conversación no está abierta en una terminal. Mientras no lo está, `onWait` lo
 * cuenta una vez por causa y `stopped` permite dejarlo. Devuelve si llegó a correr.
 */
async function whenFree(root, { id, env, pollMs, onWait, stopped }, operation) {
  for (;;) {
    if (await stopped()) return false;
    const unattended = await liveUnattended(root);
    if (await heldInTerminal(await readConversation(id, env), env)) {
      await onWait({ key: "terminal", text: t("Tienes esta conversación abierta en la terminal. Sigo desde aquí en cuanto la cierres.") });
    } else if (unattended) {
      await onWait({ key: unattended.session_id, text: t("Nilo está trabajando solo en este proyecto. Empiezo en cuanto termine; no abrirá otra sesión mientras tanto.") });
    } else {
      let entered = false;
      try {
        await withLock(chatPaths(env).locks, projectLock(root), () => { entered = true; return operation(); }, { timeoutMs: 0 });
        return true;
      } catch (error) {
        // Un candado ocupado es esperar; un fallo de lo que ya corría es un fallo.
        if (entered || (error.code !== "LOCK-BUSY" && !WINDOWS_BUSY.has(error.code))) throw error;
        await onWait(await occupant(root, id, env));
      }
    }
    await pause(pollMs);
  }
}

/** Lo que el agente tiene que saber de este turno y no puede ver: que le leen en un chat, y hasta dónde llega. */
const chatGuide = ({ available: walled, covered = [], exposed = [], docker = null }, env) => toAgent(() => [
  t("[Nilo: este mensaje llega de un chat. El propietario te lee en el celular, sin terminal: contéstale corto y en palabras simples, y no le pidas que ejecute algo que puedas hacer tú."),
  t("Nadie puede contestar a mitad del turno: si necesitas una decisión suya, termina preguntándosela."),
  t("Las preguntas del Human-Gate le llegan solas a este chat, con sus opciones, y al contestarlas sigues: no las repitas ni las contestes tú."),
  ...(walled ? [
    t("Trabajas encerrado en la carpeta de este proyecto: dentro ejecuta lo que haga falta (pruebas, instalaciones, commits) sin pedir permiso. El resto del equipo, su Docker y otros proyectos no se alcanzan."),
    ...(docker ? [docker.problem ? t`Este proyecto tiene su propio Docker, pero no arranca: ${docker.problem.split("\n")[0]}. Díselo.` : PROJECT_DOCKER_NOTE] : []),
    t("Si algo necesita salir de ahí (reiniciar un servicio, el Docker del equipo), no le des una orden para copiar: no tiene dónde pegarla. Pídela con `ejecutar 'ORDEN'` (está en /run/nilo/door): se la enseña entera, con los ficheros del proyecto que nombra, y con su «sí» Nilo la ejecuta en su equipo y te devuelve el resultado, que él también ve. Sin `sudo`. No busques otra vía."),
    t("`git push`, `git fetch`, `git pull` y `gh` le enseñan la orden exacta y esperan su «sí». No se lo preguntes tú aparte: di en una frase qué vas a hacer y lanza la orden una vez, sola y en primer plano."),
    t("Publicar el proyecto se pide igual, con `nilo deploy`: él ve qué versión sale y qué cambió, y lo que no esté guardado en git no sale."),
    t("Si el proyecto no está en GitHub y quiere subirlo, propónselo con `gh repo create NOMBRE --private` (o --public si lo pide él, y --description): ve la cuenta y el nombre antes de permitirlo. Después añade el remoto y sube."),
    ...(insideHost(env) ? [t("Estás en Linux sobre una carpeta de Windows. Lo que ya está instalado en el proyecto (`node_modules` y parecidos) puede ser de Windows: no lo reinstales ni lo borres, porque rompería el suyo. Si unas pruebas no corren por eso, dilo.")] : []),
    ...(covered.length ? [t`Los ficheros con claves están tapados y no se pueden leer: ${covered.slice(0, 20).join(", ")}. Si unas pruebas fallan por eso, no lo rodees: dile que puede permitirlo en ese equipo, en la carpeta del proyecto, con \`nilo chat:project --secrets\`.`] : []),
    t`No leas ni enseñes ${exposed.length ? exposed.slice(0, 20).join(", ") : t("los ficheros .env")}${either(covered.length && !exposed.length, "", ": los programas del proyecto sí los usan")}.]`,
  ] : [t("En este turno sólo puedes consultar: no cambies archivos ni hagas commits. Si te pide un cambio, dile qué harías.]")]),
].join("\n"));

const relativeTo = (root, path) => relative(root, path).split(sep).join("/");

/**
 * `nilo chat:turn --conversation ID` (interno): el dueño de un turno. Espera su
 * sitio en el proyecto, le da al agente lo que el propietario escribió, cuenta lo
 * que hace y sigue mientras queden mensajes sin recibir.
 */
export async function runTurn({ conversationId: id, env = process.env, beatMs = BEAT_MS, pollMs = POLL_MS, limitMs = TURN_LIMIT_MS, waitMs = undefined, unreadMs = UNREAD_MS, enclose = openWall, beyond = process.platform === "win32" ? workInWsl : null } = {}) {
  const opened = await readConversation(id, env);
  const queued = opened.turn ? await readTurn(id, opened.turn.id, env) : null;
  if (!queued || queued.runner) throw new Error(t`CHAT-TURN-TAKEN: el turno de ${id} ya tiene quien lo lleve o ya terminó`);
  const root = opened.project;
  const turn = { id, turnId: opened.turn.id, root, env, beatMs, limitMs, record: { ...queued, runner: runnerOf(env), heartbeat_at: new Date().toISOString() }, written: 0, waitMs, unreadMs, enclose, beyond };
  await persistTurn(turn, turn.record, { force: true });
  const beating = setInterval(() => { persistTurn(turn, { ...turn.record, heartbeat_at: new Date().toISOString() }).catch(() => {}); }, PERSIST_MS);
  const stopped = () => exists(stopPath(id, turn.turnId, env));
  const told = new Set();
  try {
    // Que él escriba es estar presente, use la CLI que use: `wake` no abre nada en este proyecto mientras tanto.
    await recordPresence(root, id, { snapshot: await stateSnapshot(root), chat: true }).catch(() => null);
    const ran = await whenFree(root, { id, env, pollMs, stopped, onWait: async ({ key, text }) => {
      if (told.has(key)) return;
      told.add(key);
      await updateConversation(id, (conversation) => { if (conversation.turn) conversation.turn.status = "WAITING"; appendMessage(conversation, { role: "notice", kind: "waiting", text }); }, env);
    } }, () => enclosed(turn));
    if (!ran) await updateConversation(id, (conversation) => stopConversation(conversation, turn.turnId), env);
  } catch (error) {
    await updateConversation(id, (conversation) => { finish(conversation, turn.turnId, "FAILED", t`No pude terminar este turno: ${error.message.slice(0, ERROR_CHARS)}`); }, env);
    throw error;
  } finally {
    clearInterval(beating);
    turn.ended = true;
    for (const path of [turnPath, stopPath]) await rm(path(id, turn.turnId, env), { force: true });
  }
  return { conversation: id, turn: turn.turnId, ...(await readConversation(id, env)).last_turn };
}

/** El registro del proceso del turno: sólo lo escribe él. Un latido sin nada nuevo se escribe de tarde en tarde. */
async function persistTurn(turn, snapshot, { force = false } = {}) {
  // El de un turno que trabaja dentro de WSL lo lleva quien lo lanzó.
  if (turn.ended || turn.guest) return;
  const changed = ["child_pid", "heartbeat_error"].some((key) => snapshot[key] !== turn.record[key]);
  turn.record = snapshot;
  if (!force && !changed && Date.now() - turn.written < PERSIST_MS) return;
  turn.written = Date.now();
  await writeJsonAtomic(turnPath(turn.id, turn.turnId, turn.env), snapshot);
}

/** Corre el turno con su encierro y su puerta. Donde no arranca sólo se consulta, y se dice una vez por conversación con lo que lo arregla. */
async function enclosed(turn) {
  const { id, turnId, root, env, limitMs } = turn;
  const { show, secrets = false } = await readChatProject(root, env);
  try {
    const { provider, session_started: started, place = null, consults = null } = await readConversation(id, env);
    // La sesión de la CLI vive donde empezó: una que empezó fuera no se puede seguir dentro.
    const outside = started && !place && turn.beyond ? { available: false, cause: consults ?? "started-outside", why: t("esta conversación ya empezó en Windows, donde sólo puedo consultar. Abre otra con /nueva"), steps: [] } : null;
    const wall = outside ?? await turn.beyond?.({ id, turnId, root, env, show, secrets, provider, limitMs });
    if (wall !== null) await work(turn, { show, secrets, wall });
  } finally { await checkProtection(root, { seen: t("al terminar un turno del chat"), env }); }
}

/** El trabajo de un turno al otro lado de `#chat/wsl`. `ready(encierro)` dice si se pudo poner; si no, aquí no se hace nada. */
export async function workTurn({ id, turnId, root, env, limitMs = TURN_LIMIT_MS, ready, ...rest }) {
  const turn = { id, turnId, root, env, beatMs: BEAT_MS, limitMs, unreadMs: UNREAD_MS, enclose: openWall, guest: true, record: { turn_id: turnId } };
  await work(turn, { ...rest, ready });
}

async function work(turn, { show, secrets, homes, git, wall = null, ready = null }) {
  const { id, turnId, root, env, waitMs } = turn;
  const gate = process.platform === "linux" ? await openGate({ root, handle: gatekeeper({ id, turnId, root, env, wall: () => turn.wall, ...(waitMs ? { waitMs } : {}) }) }) : null;
  try {
    turn.wall = wall ?? await turn.enclose({ root, env, door: gate?.directory ?? null, shown: show, secrets, homes, git, docker: await useProjectDocker(root, { env, exact: true }) });
    await ready?.(turn.wall);
    if (ready && !turn.wall.available) return;
    if (ready) await updateConversation(id, (conversation) => { conversation.place = "wsl"; }, env);
    if (turn.wall.available) {
      await pinRepository({ root, wall: turn.wall, env });
      await tellExposed(turn);
    }
    else {
      await updateConversation(id, (conversation) => {
        delete conversation.place;
        if (conversation.consults === turn.wall.cause) return;
        conversation.consults = turn.wall.cause;
        appendMessage(conversation, { role: "notice", kind: "consult", text: [t`Aquí puedo mirar y contestarte, pero no cambiar código: ${turn.wall.why}.`, ...(turn.wall.steps.length ? [t("Para que pueda, en ese equipo:"), ...turn.wall.steps] : [])].join("\n") });
      }, env);
    }
    while (await converse(turn)) { /* queda algo que escribió mientras trabajaba */ }
  } finally {
    await turn.wall?.close?.();
    await gate?.close();
  }
}

/** Una clave que guarda git no se puede tapar: se dice una vez por conversación. */
async function tellExposed({ id, env, wall: { exposed = [] } }) {
  if (!exposed.length) return;
  await updateConversation(id, (conversation) => {
    if (conversation.exposed === exposed.join()) return;
    conversation.exposed = exposed.join();
    appendMessage(conversation, { role: "notice", kind: "exposed", text: t`${exposed.join(", ")} ${either(exposed.length === 1, "parece guardar claves y está", "parecen guardar claves y están")} en git, así que aquí no ${either(exposed.length === 1, "lo puedo", "los puedo")} tapar: el agente podría leer${either(exposed.length === 1, "lo", "los")}.` });
  }, env);
}

/** Una señal que se aborta si él pide parar mientras corre una orden suya: la CLI aún no late. */
function watchStop({ id, turnId, env, beatMs }) {
  const stopping = new AbortController();
  const timer = setInterval(async () => { if (await exists(stopPath(id, turnId, env))) stopping.abort(); }, beatMs);
  return { signal: stopping.signal, end: () => clearInterval(timer) };
}

/**
 * Lo paró él. Lo que escribió con el trabajo ya en marcha se guarda para su mensaje
 * siguiente (ML1, 1.8.0); si aún esperaba su sitio, lo que se para es justo ese mensaje.
 * Un permiso concedido que no llegó a correr se retira siempre.
 */
export function stopConversation(conversation, turnId) {
  if (conversation.turn?.id !== turnId) return;
  withdrawApprovals(conversation);
  const running = conversation.turn.status === "RUNNING";
  const waiting = pendingMessages(conversation);
  const kept = waiting.filter((message) => running && !message.granted);
  const dropped = waiting.filter((message) => !kept.includes(message));
  for (const message of dropped) message.withdrawn = true;
  finish(conversation, turnId, "STOPPED", [t("Lo paraste."), ...(dropped.length ? [running ? t("Lo que habías permitido y no llegó a ejecutarse ya no se ejecuta.") : t("Lo que habías escrito y aún esperaba no se ha enviado.")] : []),
    ...(kept.length ? [t`Lo leerá con tu próximo mensaje: ${kept.map((message) => t`«${message.text.length > KEPT_CHARS ? `${message.text.slice(0, KEPT_CHARS)}…` : message.text}»`).join(" ")}`] : [])].join(" "));
}

/**
 * Le da al agente lo que espera y recoge lo que cuenta. Devuelve si hay que seguir:
 * sin nada pendiente, o tras un final que no fue bueno, cierra el turno.
 */
async function converse(turn) {
  const { id, env } = turn;
  const batch = await updateConversation(id, (conversation) => {
    const waiting = pendingMessages(conversation);
    if (!waiting.length) { finish(conversation, turn.turnId, "COMPLETED"); return null; }
    for (const message of waiting) message.turn = turn.turnId;
    conversation.turn = { id: turn.turnId, status: "RUNNING", started_at: conversation.turn?.started_at ?? new Date().toISOString() };
    return { provider: conversation.provider, account: conversation.account, session: conversation.provider_session, started: conversation.session_started, copies: conversation.adopted === "copy",
      spoken: Boolean(conversation.adopted) || conversation.messages.some((message) => message.role === "agent"),
      seqs: waiting.map((message) => message.seq),
      // Lo permitido corre una vez: queda dicho antes de correrlo.
      parts: waiting.map((message) => ({ text: message.text, granted: message.granted ? conversation.approvals.find((approval) => approval.id === message.granted) : null })), images: waiting.flatMap((message) => message.images ?? []) };
  }, env);
  if (!batch) return false;
  const texts = [];
  const stopping = watchStop(turn);
  try {
    for (const { text, granted } of batch.parts) {
      if (stopping.signal.aborted) break;
      texts.push(!granted ? text : grantedPrompt(granted, turn.wall.available ? await runOrder(granted.order, { id, root: turn.root, env, wall: turn.wall, signal: stopping.signal })
        : { code: 1, stdout: "", stderr: toAgent(() => t("Nilo no pudo ejecutarla: el encierro no arranca en este equipo.")) }));
    }
  } finally { stopping.end(); }
  if (stopping.signal.aborted) {
    // Lo que venía con la orden no lo ha leído ningún agente.
    await updateConversation(id, (conversation) => {
      for (const message of conversation.messages) if (batch.seqs.includes(message.seq) && !message.granted) delete message.turn;
      stopConversation(conversation, turn.turnId);
    }, env);
    return false;
  }
  batch.text = texts.join("\n\n");
  const lines = CHAT_LINES[batch.provider];
  let run = await launch(turn, batch);
  const said = `${run.structured?.error?.message ?? ""}\n${run.result.stderr}`;
  if (run.record.status !== "INTERRUPTED" && run.result.code !== 0) {
    // La CLI dice si la sesión existe: una que no guardó se abre de nuevo y una que quedó creada se retoma.
    if (batch.started && lines.missing?.test(said)) {
      if (batch.spoken) await updateConversation(id, (conversation) => { appendMessage(conversation, { role: "notice", kind: "session", text: t("La CLI ya no guarda esta conversación: sigo en una nueva, sin lo que hablamos antes.") }); }, env);
      run = await launch(turn, { ...batch, session: null, started: false });
    } else if (!batch.started && lines.taken?.test(said)) run = await launch(turn, { ...batch, session: run.session, started: true });
  }
  return closeRun(turn, batch, run);
}

/** Lo que el agente acaba de leer a mitad del turno. */
const receiveNow = ({ id, turnId, env }, seqs) => updateConversation(id, (conversation) => {
  for (const message of conversation.messages) if (seqs.includes(message.seq) && !message.withdrawn) { message.turn = turnId; message.read_at = new Date().toISOString(); }
}, env);

/**
 * La entrada de la CLI mientras trabaja (ML2, 1.8.0): `feed` le manda lo que él haya
 * escrito, `hear` atiende sus confirmaciones y cierra la entrada cuando acabó y no le
 * queda nada por leer. Un permiso concedido no va por aquí: antes hay que correrlo.
 */
function talkWhileWorking({ turn, lines: { live, input }, bring, received }) {
  const { id, env } = turn;
  const sent = new Map();
  let stdin = null;
  let ended = null;
  let feeding = null;
  const close = () => { stdin?.end(); stdin = null; };
  const unread = () => [...sent.values()].some((entry) => !entry.read);
  const pass = async () => {
    if (!stdin) return;
    const known = [...sent.values()].flatMap(({ seqs }) => seqs);
    for (const message of pendingMessages(await readConversation(id, env))) {
      if (message.granted || known.includes(message.seq)) continue;
      const text = input(message.text, await bring(message.images ?? []));
      if (!stdin) return;
      const uuid = randomUUID();
      sent.set(uuid, { seqs: [message.seq], read: false });
      stdin.write(live.message(uuid, text));
    }
  };
  // De uno en uno: el latido y el final no mandan dos veces lo mismo.
  const feed = () => (feeding ??= pass().finally(() => { feeding = null; }));
  const settle = async () => {
    await feed();
    if (ended !== null && (!unread() || Date.now() - ended > turn.unreadMs)) close();
  };
  return {
    first: (prompt) => { const uuid = randomUUID(); sent.set(uuid, { seqs: [], read: false }); return live.message(uuid, prompt); },
    open: (child) => { stdin = child.stdin; child.once("close", () => { stdin = null; }); },
    feed: () => settle().catch(() => {}),
    hear(event) {
      const read = sent.get(live.confirms(event));
      if (read) { read.read = true; ended = null; if (read.seqs.length) received(read.seqs); }
      const end = live.ends(event);
      if (!end) return;
      ended = Date.now();
      if (end.failed) close(); else settle().catch(close);
    },
  };
}

/** Arranca la CLI con la cuenta de la conversación y guarda lo que va diciendo, en orden. */
async function launch(turn, batch) {
  const { id, root, env } = turn;
  const agent = EXTERNAL_AGENTS[batch.provider];
  const lines = CHAT_LINES[batch.provider];
  const session = batch.session ?? (agent.output.session === "assigned" ? randomUUID() : null);
  // Lo que la CLI lee por su ruta va en el proyecto: relativa, llega igual a la línea de comandos en cualquier sistema.
  const directory = join(harnessPaths(root).runtime, "chat", turn.turnId);
  await mkdir(directory, { recursive: true });
  const settings = join(directory, "settings.json");
  const walled = turn.wall.available;
  await writeJsonAtomic(settings, { ...EXTERNAL_AGENTS[batch.provider].roleRuns.settings, permissions: chatPermissions(walled) });
  const bring = async (paths) => {
    const here = paths.map((path) => fromHost(path, env));
    for (const image of here) await copyFile(image, join(directory, basename(image)));
    return here.map((image) => relativeTo(root, join(directory, basename(image))));
  };
  const images = await bring(batch.images);
  const own = await accountEnvironment(batch.provider, parseAccount(batch.account).name, env);
  let queue = updateConversation(id, (conversation) => { conversation.provider_session = session; conversation.session_started = batch.started; }, env);
  const kept = [];
  const talk = lines.live ? talkWhileWorking({ turn, lines, bring, received: (seqs) => { queue = queue.then(() => receiveNow(turn, seqs)); queue.catch(() => {}); } }) : null;
  const onLine = (line) => {
    const event = parseLine(line);
    if (!event) return;
    if (lines.keeps(event)) kept.push(event);
    talk?.hear(event);
    const heard = lines.read(event);
    if (!heard.length) return;
    queue = queue.then(() => updateConversation(id, (conversation) => {
      for (const entry of heard) {
        if (entry.kind === "session") { conversation.provider_session = entry.id; conversation.session_started = true; if (conversation.adopted) conversation.adopted = "same"; }
        else appendMessage(conversation, { role: entry.kind === "text" ? "agent" : "step", text: entry.text.replaceAll(`${root}${sep}`, "").replaceAll(root, ".") });
      }
    }, env));
    // Se espera al terminar; mientras, un fallo de escritura no puede quedar sin dueño.
    queue.catch(() => {});
  };
  const supervisor = superviseProcess({ ...turn.record, provider: batch.provider, status: "RUNNING" }, { root, persist: (snapshot) => persistTurn(turn, snapshot), beatMs: turn.beatMs,
    onBeat: async () => {
      if (await exists(stopPath(id, turn.turnId, env))) return { by: "stop" };
      await talk?.feed();
      return null;
    } });
  const prompt = `${chatGuide(turn.wall, env)}\n\n${batch.text}`;
  let result;
  let record;
  try {
    result = await runCli(agent.command, lines.args({ session, started: batch.started, copies: batch.copies, settings: relativeTo(root, settings), images, walled }), {
      cwd: root, env: { ...(walled ? { ...wallEnvironment(own.env), ...turn.wall.environment } : own.env), [CHAT_ENV]: id }, ...(walled ? { prefix: turn.wall.agent() } : {}),
      input: talk ? talk.first(lines.input(prompt, images)) : lines.input(prompt, images), keepInput: Boolean(talk), timeoutMs: turn.limitMs, onSpawn: (child) => { supervisor.attach(child); talk?.open(child); }, onLine });
  } finally {
    record = await supervisor.stop();
    await rm(directory, { recursive: true, force: true });
  }
  await queue;
  const ended = lines.live ? [lines.live.joined(kept)].filter(Boolean) : kept;
  const stdout = ended.map((event) => JSON.stringify(event)).join("\n");
  return { session, own, record, result: { ...result, stdout }, stdout, structured: parseStructured(agent.output.format, stdout) };
}

const clock = (iso) => new Date(iso).toLocaleString(locale(), { weekday: "long", hour: "2-digit", minute: "2-digit" });

/** Por qué no terminó, en palabras del propietario, y qué puede hacer desde el chat. */
async function endingNotice(turn, batch, ending, run) {
  const agent = EXTERNAL_AGENTS[batch.provider];
  const account = accountLabel(batch.account);
  const free = (await freeAccounts(turn.root, { env: turn.env })).filter((key) => key !== batch.account && parseAccount(key).provider === batch.provider).map(accountLabel).join(", ");
  if (ending.status === "EXHAUSTED") {
    return t`La cuenta ${account} se quedó sin cupo${ending.resets_at ? t`; vuelve el ${clock(ending.resets_at)}` : ""}. ${free ? t`Con cupo: ${free}. Se cambia con /cuenta.` : t("No hay otra cuenta tuya con cupo para esta conversación.")}`;
  }
  if (ending.status === "AUTH") {
    const { name } = parseAccount(batch.account);
    return t`La cuenta ${account}${name === "default" ? "" : t` de ${agent.name}`} no tiene la sesión iniciada. En ese equipo${name === "default" ? placeOf(turn.env) : ""}: ${name === "default" ? agent.auth.login : `nilo account:connect ${name}${batch.provider === "claude" ? "" : ` --provider ${batch.provider}`}`}${free ? t`\nO sigue con otra: ${free}. Se cambia con /cuenta.` : ""}`;
  }
  if (ending.status === "TIMED_OUT") return t`Llevaba ${Math.round(turn.limitMs / 60_000)} minutos y lo paré. Escribe para continuar.`;
  const detail = String(ending.message ?? run.result.stderr ?? "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join("\n").slice(-ERROR_CHARS);
  if (ending.status === "UNAVAILABLE") return t`${agent.name} no respondió. Vuelve a escribir dentro de un rato.${detail ? `\n${detail}` : ""}`;
  return t`${agent.name} falló${detail ? `: ${detail}` : t` (salió con ${run.result.code})`}`;
}

/** Cómo terminó: lo que le toca a la cuenta, lo que gastó y lo que lee el propietario. Devuelve si el turno puede seguir. */
async function closeRun(turn, batch, run) {
  const { id, root, env } = turn;
  const agent = EXTERNAL_AGENTS[batch.provider];
  const session = run.structured?.session_id ?? run.session;
  const ending = run.record.status === "INTERRUPTED" ? { status: "INTERRUPTED" } : await runEnding(agent, { access: "read", result: run.result, structured: run.structured, env: run.own.env });
  // Un cupo agotado o una sesión caída es de la cuenta, y lo sabe todo Nilo; una que funcionó levanta su pausa.
  // La de la CLI de dentro de WSL no es la de Windows: que le falte la sesión no dice nada de la otra.
  if (!(turn.guest && ending.status === "AUTH" && run.own.account === "default")) await recordProviderEnding(root, { session_id: session ?? id, provider: batch.provider, account: run.own.account, status: ending.status, resets_at: ending.resets_at ?? null }, { env });
  await recordTurnUsage(root, { session, agent, run, batch, ending });
  if (ending.status === "COMPLETED") return true;
  const notice = ending.status === "INTERRUPTED" ? null : await endingNotice(turn, batch, ending, run);
  await updateConversation(id, (conversation) => {
    if (notice === null) stopConversation(conversation, turn.turnId);
    else finish(conversation, turn.turnId, ending.status, notice, ending.resets_at ? { resets_at: ending.resets_at } : {});
  }, env);
  return false;
}

/**
 * Lo que gastó, en el registro del proyecto. Una sesión se mide por lo acumulado:
 * si ya la midió su propio hook, manda; si no, a lo anterior se le suma este turno.
 */
async function recordTurnUsage(root, { session, agent, run, batch, ending }) {
  if (!session) return;
  const executor = `${batch.provider}:chat`;
  const [previous] = await readUsage(root, { source: "session", session });
  if (previous && previous.executor !== executor && !previous.unmeasured) return;
  const spent = outputUsage(agent.output, agent.name, run.stdout);
  const before = previous ? { tokens: previous.tokens, model: previous.model, models: previous.models, cost_usd: previous.cost_usd, duration_ms: previous.duration_ms, turns: previous.turns } : null;
  await recordUsage(root, { source: "session", provider: batch.provider, account: run.own.account, role: "orchestrator", executor, session_id: session,
    ...(before ? joinUsage(before, spent) : spent), ending: ending.status, started_at: previous?.started_at ?? new Date().toISOString() });
}
