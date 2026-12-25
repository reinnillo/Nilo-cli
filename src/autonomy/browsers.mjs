import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists } from "#core/paths";
import { EXTERNAL_ENV } from "#agents/roles";
import { assertAttended, machinePaths } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * Los navegadores que el propietario autorizó a actuar desde la página (IW1,
 * 1.8.0). Escuchar en 127.0.0.1 no dice quién pide: llegan otra web abierta en su
 * navegador, otro usuario del servidor y cualquier agente. Por eso un navegador
 * se autoriza una vez, con un código de un solo uso que sólo sale en una terminal
 * con una persona delante, y desde entonces presenta dos cosas:
 * - una cookie que el código de la página no puede leer;
 * - una clave que la página guarda para su propia dirección: una cookie la reciben
 *   todos los puertos del equipo, también el de una aplicación que escribe un agente.
 *
 * Vale para una página: la de un proyecto (`root`) o la que se nombre en su lugar. Se guarda en la carpeta de Nilo del equipo,
 * que el encierro del chat tapa, y sólo las huellas de cada cosa. Un agente sin
 * encierro corre con el mismo usuario que el propietario: esto evita que actúe por
 * descuido, no a quien se lo proponga.
 */

export const CODE_MINUTES = 10;
const CODE_ATTEMPTS = 5;
export const BROWSER_DAYS = 180;
const DAY_MS = 86_400_000;

const storePath = (env) => join(machinePaths(env).home, "view-browsers.json");
const digest = (value) => createHash("sha256").update(String(value ?? "")).digest("hex");
/** El código es corto: su huella cuesta calcularla, para que leerla no baste para probarlos todos. */
const slowDigest = (code, salt) => scryptSync(code, salt, 32).toString("hex");
const same = (left, right) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const refused = (code, message, more = {}) => Object.assign(new Error(`${code}: ${message}`), { code, ...more });

async function readStore(env, now) {
  const path = storePath(env);
  const { codes = [], browsers = [] } = (await exists(path)) ? await readJson(path) : {};
  return { codes: codes.filter((entry) => Date.parse(entry.expires_at) > now.getTime()),
    browsers: browsers.filter((entry) => Date.parse(entry.seen_at) > now.getTime() - BROWSER_DAYS * DAY_MS) };
}

async function change(env, now, update) {
  return withLock(machinePaths(env).locks, "view-browsers", async () => {
    const store = await readStore(env, now);
    const result = update(store);
    await writeJsonAtomic(storePath(env), { schema_version: "1.0.0", ...store });
    await chmod(storePath(env), 0o600);
    return result;
  });
}

/** Autorizar es de una persona: ni una sesión desatendida ni un run lo hacen por ella. */
export function assertPerson(env, action) {
  assertAttended(env, action);
  if (env[EXTERNAL_ENV]) throw refused("VIEW-OWNER-ONLY", t`${action} es del propietario, y lo está pidiendo un agente`);
}

/** Un código nuevo para la página de `root`: sustituye al que hubiera sin usar. */
export async function issueCode(root, { env = process.env, now = new Date() } = {}) {
  assertPerson(env, t("autorizar un navegador"));
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const salt = randomBytes(16).toString("hex");
  const expires = new Date(now.getTime() + CODE_MINUTES * 60_000).toISOString();
  await change(env, now, (store) => {
    store.codes = [...store.codes.filter((entry) => entry.root !== root), { root, salt, hash: slowDigest(code, salt), attempts: 0, expires_at: expires }];
  });
  return { code: `${code.slice(0, 3)} ${code.slice(3)}`, expires_at: expires };
}

/** Cambia un código por la cookie y la clave de ese navegador. Un código gastado, caducado o fallado cinco veces no vale. */
export async function pairBrowser(root, { code, name, port, order = "nilo view:allow", env = process.env, now = new Date() }) {
  const typed = String(code ?? "").replace(/\D/g, "");
  const cookie = randomBytes(32).toString("base64url");
  const key = randomBytes(32).toString("base64url");
  const outcome = await change(env, now, (store) => {
    const pending = store.codes.find((entry) => entry.root === root);
    if (!pending) return { reason: t`ese código ya se usó o caducó: pide otro con ${order}` };
    if (!same(slowDigest(typed, pending.salt), pending.hash)) {
      pending.attempts += 1;
      if (pending.attempts < CODE_ATTEMPTS) return { reason: t("ese no es el código que salió en tu terminal") };
      store.codes = store.codes.filter((entry) => entry !== pending);
      return { reason: t`demasiados intentos: pide otro código con ${order}` };
    }
    store.codes = store.codes.filter((entry) => entry !== pending);
    const browser = { id: randomBytes(4).toString("hex"), root, name, port, cookie: digest(cookie), key: digest(key), paired_at: now.toISOString(), seen_at: now.toISOString() };
    store.browsers.push(browser);
    return { browser };
  });
  if (outcome.reason) throw refused("VIEW-CODE-INVALID", outcome.reason);
  return { id: outcome.browser.id, cookie, key };
}

/** El navegador que presenta esa cookie y esa clave para la página de `root`, o `null`. */
export async function pairedBrowser(root, { cookie, key }, { env = process.env, now = new Date() } = {}) {
  if (!cookie || !key) return null;
  const [cookieHash, keyHash] = [digest(cookie), digest(key)];
  const found = (await readStore(env, now)).browsers.find((entry) => entry.root === root && same(entry.cookie, cookieHash) && same(entry.key, keyHash));
  if (!found) return null;
  // Un navegador que se usa no caduca: se apunta una vez al día.
  if (now.getTime() - Date.parse(found.seen_at) > DAY_MS) await change(env, now, (store) => { for (const entry of store.browsers) if (entry.id === found.id) entry.seen_at = now.toISOString(); });
  return { id: found.id, name: found.name };
}

/** Los autorizados para la página de `root`, sin nada con que entrar. */
export const listBrowsers = async (root, { env = process.env, now = new Date() } = {}) => (await readStore(env, now)).browsers
  .filter((entry) => entry.root === root).map(({ id, name, port, paired_at, seen_at }) => ({ id, name, port, paired_at, seen_at }));

/** Deja de autorizar uno o, sin `id`, todos los de la página de `root`. */
export async function revokeBrowsers(root, id = null, { env = process.env, now = new Date() } = {}) {
  const gone = await change(env, now, (store) => {
    const leaving = store.browsers.filter((entry) => entry.root === root && (id === null || entry.id === id));
    store.browsers = store.browsers.filter((entry) => !leaving.includes(entry));
    return leaving.map((entry) => entry.id);
  });
  if (id !== null && !gone.length) throw refused("VIEW-BROWSER-UNKNOWN", t`ningún navegador autorizado de este proyecto es ${id}`);
  return { revoked: gone };
}

/** El puerto en que se autorizó el último: la clave vale para esa dirección, así que la página vuelve a él si está libre. */
export async function pairedPort(root, { env = process.env, now = new Date() } = {}) {
  const browsers = await listBrowsers(root, { env, now }).catch(() => []);
  return browsers.sort((left, right) => right.seen_at.localeCompare(left.seen_at))[0]?.port ?? null;
}
