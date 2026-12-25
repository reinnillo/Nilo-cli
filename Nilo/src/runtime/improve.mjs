import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_ENV, UNATTENDED_ENV } from "#autonomy/machine";
import { nobodyToAsk } from "#autonomy/offers";
import { cancelled, confirm } from "#core/dialog";
import { RECEIVER, improvePaths } from "#core/improve-ledger";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { t } from "#core/texts";
import { VERSION } from "#core/version";
import { FAILURE_CAUSES } from "#execution/failure-taxonomy";
import { IMPROVE_ARCHITECTURES, IMPROVE_FORMAT, IMPROVE_MAX_BYTES, IMPROVE_MAX_ROWS, IMPROVE_OTHER, IMPROVE_PROVIDERS, IMPROVE_SYSTEMS, shipmentProblems } from "#runtime/improve-format";

/**
 * Ayudar a mejorar Nilo (TL1, 1.8.0): quien quiera envía qué errores le da, en qué
 * versión y sistema. Nunca un mensaje, un argumento, una ruta ni un nombre: el envío es
 * la lista cerrada de `#runtime/improve-format`, y lo que no reconoce el propio Nilo va
 * como «otro».
 *
 * El envío se compone una vez y se guarda: lo que se enseña y lo que sale son los mismos
 * bytes. Lo que falle después va en el siguiente. Sin un sí de una persona no sale
 * ninguna conexión, y sin `RECEIVER` ni se pregunta.
 */
const DAY = 86_400_000;
export const IMPROVE_LATER_DAYS = 7;
/** Uno compuesto hace tanto ya no se envía tal cual: se vuelve a componer. */
const DRAFT_DAYS = 30;
const SEND_TIMEOUT_MS = 10_000;
const CLI_ENTRY = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));
const SOURCE = fileURLToPath(new URL("..", import.meta.url));

const stored = (path) => readJson(path).catch((error) => { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; });
const within = (at, days, now) => now.getTime() - Date.parse(at) < days * DAY;
const RELEASED = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const known = (value, list) => (list.includes(value) ? value : IMPROVE_OTHER);

/** Los códigos de Nilo son los que están escritos en su programa: uno que trajo el mensaje de otro no está. */
async function ownCodes(codes) {
  const wanted = new Set(codes); const found = new Set();
  for (const entry of wanted.size ? await readdir(SOURCE, { withFileTypes: true, recursive: true }) : []) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
    for (const [code] of (await readFile(join(entry.parentPath ?? entry.path, entry.name), "utf8")).matchAll(/\b[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)*\b/g)) if (wanted.has(code)) found.add(code);
  }
  return found;
}

/** Suma las líneas iguales y deja las que más se repiten, hasta el tope. */
function tally(notes, fields) {
  const rows = new Map();
  for (const note of notes) {
    const key = JSON.stringify(fields.map((field) => note[field]));
    const row = rows.get(key) ?? { ...Object.fromEntries(fields.map((field) => [field, note[field]])), count: 0 };
    row.count = Math.min(100_000, row.count + (note.count ?? 1)); rows.set(key, row);
  }
  return [...rows.values()].sort((left, right) => right.count - left.count).slice(0, IMPROVE_MAX_ROWS);
}

/** Lo apuntado que aún no está en un envío. Se aparta antes de leerlo: un error que llegue ahora va en el siguiente. */
async function takeNotes(paths) {
  if (!existsSync(paths.taken)) await rename(paths.counts, paths.taken).catch((error) => { if (error.code !== "ENOENT") throw error; });
  const text = await readFile(paths.taken, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
  return text.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/** El envío que toca: el que ya se compuso y se enseñó, o uno nuevo con lo apuntado. Siempre bajo el candado. */
async function currentDraft(paths, { env, now, refresh = false, keep = true }) {
  const draft = await stored(paths.draft); const choice = await stored(paths.choice);
  if (draft && !refresh && within(draft.day, DRAFT_DAYS, now)) return draft;
  const notes = (keep ? await takeNotes(paths) : []).filter((note) => RELEASED.test(note?.nilo));
  const commands = new Set((await import("#cli/usage")).usageContracts().keys());
  const codes = await ownCodes(notes.map((note) => note.code).filter(Boolean));
  const errors = notes.filter((note) => note.code).map((note) => ({ nilo: note.nilo, command: commands.has(note.command) ? note.command : IMPROVE_OTHER, code: codes.has(note.code) ? note.code : IMPROVE_OTHER }));
  const home = env.HOME || env.USERPROFILE || homedir();
  const next = { format: IMPROVE_FORMAT, id: randomUUID(), install: choice?.install ?? draft?.install ?? randomUUID(), day: now.toISOString().slice(0, 10), nilo: VERSION, node: Number(process.versions.node.split(".")[0]),
    system: known(process.platform, IMPROVE_SYSTEMS), arch: known(process.arch, IMPROVE_ARCHITECTURES), providers: IMPROVE_PROVIDERS.filter((provider) => existsSync(join(home, `.${provider}`))),
    rows: tally([...draft?.rows ?? [], ...errors], ["nilo", "command", "code"]), causes: tally([...draft?.causes ?? [], ...notes.filter((note) => FAILURE_CAUSES.includes(note.cause))], ["nilo", "cause"]) };
  // Lo que no cabe se deja fuera por lo que menos se repite, no se corta por la mitad.
  while (Buffer.byteLength(JSON.stringify(next)) > IMPROVE_MAX_BYTES) (next.rows.length ? next.rows : next.causes).pop();
  const wrong = shipmentProblems(next);
  if (wrong.length) throw new Error(t`IMPROVE-SHIPMENT-INVALID: el envío no cumple su propio formato (${wrong.join(", ")}); no se envía nada`);
  if (!keep) return next;
  await writeJsonAtomic(paths.draft, next);
  await rm(paths.taken, { force: true });
  return next;
}

const locked = (env, work) => { const paths = improvePaths(env); return withLock(paths.home, "improve", () => work(paths)); };
const answerOf = (choice) => (["accepted", "declined", "later"].includes(choice?.answer) ? choice.answer : "unanswered");
const something = (draft) => draft.rows.length + draft.causes.length > 0;

/**
 * `nilo improve`: qué contestaste, el envío exacto que saldría y el último que salió. No envía nada.
 * Aunque se haya compuesto antes, mientras no digas que sí se pone al día con lo que falló desde entonces.
 */
export async function improveStatus({ env = process.env, now = new Date(), receiver = RECEIVER } = {}) {
  return locked(env, async (paths) => {
    const choice = await stored(paths.choice); const answer = answerOf(choice);
    if (answer === "declined") return { status: answer, receiver, at: choice.at, why: t("Dijiste que no: Nilo no cuenta ni envía nada. Si cambias de idea: nilo improve --yes") };
    const shipment = await currentDraft(paths, { env, now, refresh: answer !== "accepted", keep: Boolean(receiver) });
    const last = await stored(paths.sent);
    return { status: receiver ? answer : "not-ready", receiver, shipment, has_something: something(shipment), ...(last?.shipment ? { last_sent: { at: last.sent_at, shipment: last.shipment } } : {}),
      why: !receiver ? t("Todavía no hay quien reciba estos envíos: Nilo no cuenta tus errores, no pregunta y no envía nada. Esto es sólo la forma que tendrían.")
        : answer === "accepted" ? t("Se envía como mucho una vez al día, y sólo si hay algo que contar.") : t("No se ha enviado nada. Esto es, exactamente, lo que saldría si aceptas.") };
  });
}

/** La respuesta del propietario. Un «no» borra lo pendiente y el número de esta instalación. */
export async function answerImprove({ answer, env = process.env, now = new Date(), receiver = RECEIVER } = {}) {
  if (!["accepted", "declined", "later"].includes(answer)) throw new Error(t("IMPROVE-ANSWER: --yes (sí), --decline (no, y borra lo pendiente) o --later (más tarde)"));
  // Decir que no puede cualquiera; que sí, sólo una persona que lo ha leído.
  if (answer === "accepted") {
    if (!receiver) throw new Error(t("IMPROVE-NOT-READY: todavía no hay quien reciba estos envíos, así que no hay nada que aceptar. Nilo no envía nada"));
    if (nobodyToAsk(env) || env[CHAT_ENV]) throw new Error(t("IMPROVE-OWNER-ONLY: aceptar que Nilo envíe algo es del propietario; pregúntaselo a él"));
  }
  return locked(env, async (paths) => {
    const before = await stored(paths.choice);
    if (answer === "declined") for (const path of [paths.counts, paths.taken, paths.draft, paths.sent]) await rm(path, { force: true });
    const install = answer === "accepted" ? before?.install ?? (await currentDraft(paths, { env, now })).install : null;
    await writeJsonAtomic(paths.choice, { schema_version: "1.0.0", answer, at: now.toISOString(), ...(install ? { install } : {}) });
    return { status: answer, why: answer === "accepted" ? t("Gracias. Se envía como mucho una vez al día. Lo ves con nilo improve, y lo paras con nilo improve --decline")
      : answer === "declined" ? t("Hecho: Nilo no envía nada, y ya borró lo que tenía contado y el número de esta instalación.") : t`Te lo vuelve a proponer dentro de ${IMPROVE_LATER_DAYS} días, si algo falla.` };
  });
}

/**
 * La propuesta de `next`, si toca: hay quien reciba, ha fallado algo y el propietario no
 * ha contestado, o dijo «más tarde» hace una semana. Lo que se preguntó al instalar no
 * cuenta como un «no». Leerla no escribe nada.
 */
export async function improveOffer({ env = process.env, now = new Date(), receiver = RECEIVER } = {}) {
  if (!receiver || nobodyToAsk(env) || env[CHAT_ENV]) return null;
  const paths = improvePaths(env); const choice = await stored(paths.choice);
  if (["accepted", "declined"].includes(choice?.answer) || (choice?.answer === "later" && within(choice.at, IMPROVE_LATER_DAYS, now))) return null;
  const draft = await stored(paths.draft);
  if (!existsSync(paths.counts) && !existsSync(paths.taken) && !(draft && something(draft))) return null;
  return { question: t("Nilo ha dado algún error. ¿Quieres enviar a quien lo mantiene qué errores te da, para que se arreglen? Nunca nada de tu proyecto."), receiver: receiver.name,
    show: "nilo improve", commands: { yes: "nilo improve --yes", later: "nilo improve --later", no: "nilo improve --decline" }, guide: "harness-feedback",
    why: t("enséñale antes lo que da nilo improve, que es el envío exacto; pregúntaselo una vez con tu herramienta de preguntas y corre el comando de su respuesta") };
}

/**
 * Al instalar y al actualizar, delante de una persona. Se pregunta una vez: «ahora no»
 * deja que `next` lo proponga cuando algo falle. Nada de aquí deshace lo instalado.
 */
export async function askImprove({ ui, env = process.env, now = new Date(), receiver = RECEIVER }) {
  try {
    if (!receiver || nobodyToAsk(env) || await stored(improvePaths(env).choice)) return null;
    const { shipment } = await improveStatus({ env, now, receiver });
    ui.say([{ title: t("Ayudar a mejorar Nilo") }, t`Te lo recomiendo: cuando Nilo falle, ${receiver.name} sabrá qué error fue y podrá arreglarlo sin que escribas nada. Sale como mucho una vez al día, y nunca lleva nada de tu proyecto. Esto es todo lo que se enviaría hoy:`,
      { text: JSON.stringify(shipment), color: "dim" }, { text: t`Quién lo recibe y qué hace con ello: ${receiver.notice}`, color: "dim" }]);
    const accepted = await confirm(ui, t("¿Quieres ayudar enviando esto?"), false);
    if (accepted) await answerImprove({ answer: "accepted", env, now, receiver });
    else await locked(env, (paths) => writeJsonAtomic(paths.choice, { schema_version: "1.0.0", answer: "asked", at: now.toISOString() }));
    ui.say([accepted ? { status: "ok", text: t("Gracias. Lo ves y lo paras cuando quieras con nilo improve") } : { text: t("No se envía nada. Si cambias de idea: nilo improve"), color: "dim" }]);
    return accepted ? "accepted" : null;
  } catch (error) {
    if (!cancelled(error)) ui.say([{ status: "warn", text: t`${error.message}. No se envía nada` }]);
    return null;
  }
}

/** Si hoy toca enviar: hay un sí, no se intentó en el último día y hay algo que contar. */
async function due(paths, { now, receiver }) {
  if (!receiver || (await stored(paths.choice))?.answer !== "accepted") return false;
  const last = await stored(paths.sent);
  if (last?.tried_at && within(last.tried_at, 1, now)) return false;
  const draft = await stored(paths.draft);
  return existsSync(paths.counts) || existsSync(paths.taken) || Boolean(draft && something(draft));
}

/**
 * Lo lanza aparte al abrir una sesión, sin esperarlo (como la consulta de versiones).
 * Devuelve si lo lanzó.
 */
export async function launchImprove({ env = process.env, now = new Date(), receiver = RECEIVER, start = spawn } = {}) {
  if (env[UNATTENDED_ENV] || !await due(improvePaths(env), { now, receiver })) return false;
  start(process.execPath, [CLI_ENTRY, "improve", "--send"], { shell: false, windowsHide: true, detached: true, stdio: "ignore", env: { ...env, NILO_AGENT: "1" } }).on("error", () => {}).unref();
  return true;
}

/**
 * `nilo improve --send`: un intento, y como mucho uno al día, salga o no. Lo que no llegó
 * espera al día siguiente tal cual; lo que el otro lado rechaza por su contenido no se
 * repite, porque nunca entraría.
 */
export async function sendImprove({ env = process.env, now = new Date(), receiver = RECEIVER, post = fetch } = {}) {
  return locked(env, async (paths) => {
    if (!await due(paths, { now, receiver })) return { sent: false, why: t("hoy no toca enviar nada") };
    const shipment = await currentDraft(paths, { env, now });
    const last = await stored(paths.sent) ?? {};
    await writeJsonAtomic(paths.sent, { ...last, tried_at: now.toISOString() });
    if (!something(shipment)) return { sent: false, why: t("no hay nada que contar") };
    let status;
    try {
      const response = await post(receiver.url, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(shipment), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      status = response.status; await response.body?.cancel();
    } catch { return { sent: false, why: t("no hubo conexión: se intenta otro día") }; }
    const arrived = status === 200 || status === 201;
    if (!arrived && ![400, 413].includes(status)) return { sent: false, why: t`quien recibe contestó ${status}: se intenta otro día` };
    await rm(paths.draft, { force: true });
    if (arrived) await writeJsonAtomic(paths.sent, { tried_at: now.toISOString(), sent_at: now.toISOString(), shipment });
    return arrived ? { sent: true, shipment } : { sent: false, why: t`quien recibe no lo admite (${status}): se descarta` };
  });
}
