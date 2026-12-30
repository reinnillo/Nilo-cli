import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { hostAlive } from "#core/process-owners";
import { onTermination } from "#core/processes";
import { runOwned } from "#core/owned-command";
import { t } from "#core/texts";
import { PROJECT_GATE } from "#work/human-gate";
import { redactSecrets } from "#execution/redact-secrets";
import { machineDockerEnvironment } from "#execution/docker-access";
import { askCommandAuthorization, carriedAuthorization, commandAuthorization, requireCommandAuthorization } from "#execution/authorized-command";

/**
 * La persona de prueba (PP1, 1.8.0): una cuenta del sistema real, elegida por el
 * propietario, y la orden que saca su sesión. Nilo la corre y le da la sesión a quien
 * la necesita en un fichero que sólo existe mientras dura; el agente ve si funcionó,
 * nunca el valor. La cuenta va dentro de la orden, que se autoriza por su huella: no
 * hay dónde decir otra. Lo que esa cuenta puede hacer lo limita el servidor, no Nilo.
 */

export const PERSONA_ENV = "NILO_PERSONA_SESSION";
const AUTHORIZATION = { scope: "persona", configPath: ["test_persona"] };
const SESSION_MS = 60_000;
/** Ninguna sesión sirve tanto: lo que quede de una que murió sin borrarla se quita. */
const LEFT_BEHIND_MS = 2 * 3_600_000;
const SHORTEST = 8;
const failure = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });
const text = (value) => (typeof value === "string" ? value.trim() : "");

/** La persona declarada, `{ label, scope, session_command }`, o null. */
export async function testPersona(root) {
  const declared = (await readJson(harnessPaths(root).config).catch(() => null))?.test_persona;
  if (!declared) return null;
  const persona = { label: text(declared.label), scope: text(declared.scope), session_command: text(declared.session_command) };
  if (Object.values(persona).some((value) => !value)) throw failure("PERSONA-CONFIG-INVALID", t("config.test_persona necesita label, scope y session_command (nilo persona:config)"));
  return persona;
}

const planText = ({ label, scope, session_command: command }) => t`cuenta de prueba: ${label}\nsirve para: ${scope}\nsu sesión sale de: ${command}`;
const asked = ({ label, scope }) => ({ header: () => t("Cuenta"), question: () => t`¿Autorizas que Nilo entre en tu sistema real con la cuenta de prueba «${label}», que sirve para ${scope}, y lo pruebe como un usuario?` });
const authorizationOf = (root, persona) => commandAuthorization(root, { ...AUTHORIZATION, command: persona && planText(persona) });

/** `nilo persona:config [--label TEXT --scope TEXT --command TEXT]`: sin opciones, la persona y su permiso; con ellas, la cambia y lo pregunta. */
export async function configurePersona({ project = ".", label, scope, command } = {}) {
  const root = await resolveProject(project);
  const current = await testPersona(root);
  if ([label, scope, command].every((value) => value === undefined)) return { persona: current, authorization: await authorizationOf(root, current) };
  const persona = { label: text(label ?? current?.label), scope: text(scope ?? current?.scope), session_command: text(command ?? current?.session_command) };
  const missing = [["label", t("--label, cómo se llama la cuenta")], ["scope", t("--scope, para qué sirve")], ["session_command", t("--command, la orden que escribe su sesión")]].filter(([key]) => !persona[key]);
  if (missing.length) throw failure("PERSONA-CONFIG-INVALID", t`falta ${missing.map(([, what]) => what).join("; ")}`);
  if (redactSecrets(persona.session_command) !== persona.session_command) throw failure("PERSONA-SECRET-WRITTEN", t("la orden lleva una clave escrita y la leería cualquier agente: que la tome de donde el sistema la guarda"));
  // Primero la pregunta: si algo de lo escrito no se le puede enseñar, no se cambia nada.
  if ((await authorizationOf(root, persona)).status === "unasked") await askCommandAuthorization(root, { scope: AUTHORIZATION.scope, command: planText(persona), ...asked(persona) });
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  await writeJsonAtomic(file, { ...config, test_persona: { ...persona, authorized_by: carriedAuthorization(config, AUTHORIZATION.configPath, planText(persona)) } });
  const authorization = await authorizationOf(root, persona);
  return { persona, authorization, ...(authorization.status === "authorized" ? {} : { human_gate: `nilo human-gate:list --initiative ${PROJECT_GATE}` }) };
}

/** Los valores de una sesión que no pueden salir en ningún texto: entera, por líneas, y cada dato si es JSON, cabecera o cookie. */
function secretValues(session) {
  const values = new Set([session]);
  const add = (value, shortest = SHORTEST) => { const trimmed = value.trim(); if (trimmed.length >= shortest) values.add(trimmed); };
  const pieces = (value) => { add(value); for (const piece of value.split(/[\s"'=;,:]+/)) { add(piece, 16); if (piece.split(".").length === 3) for (const part of piece.split(".")) add(part, 16); } };
  const walk = (value, key = "") => {
    if (typeof value === "string") { if (!/^(domain|origin|path|name|sameSite|url)$/i.test(key)) pieces(value); }
    else if (value && typeof value === "object") for (const [name, inner] of Object.entries(value)) walk(inner, name);
  };
  let json = null;
  try { json = JSON.parse(session); } catch { /* no es JSON */ }
  if (json && typeof json === "object") walk(json); else for (const line of session.split(/\r?\n/)) pieces(line);
  for (const value of [...values]) for (const form of [encodeURIComponent(value), Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), JSON.stringify(value).slice(1, -1)]) values.add(form);
  return [...values].sort((left, right) => right.length - left.length);
}

/** Lo que tapa una sesión en cualquier texto; `within` dice si unos bytes la llevan. */
export function sessionCover(session) {
  const values = secretValues(session);
  return { hide: (said) => redactSecrets(values.reduce((clean, value) => clean.replaceAll(value, t("[SESIÓN]")), String(said ?? ""))), within: (bytes) => values.some((value) => bytes.includes(value)) };
}

/** Lo que dijo una orden que no llegó a dar sesión: sin nada que lo parezca. */
const withoutLongWords = (said) => redactSecrets(String(said)).replace(/[A-Za-z0-9_\-.+=]{20,}/g, "[TAPADO]").trim().slice(-400);

async function openSession(root, persona, env) {
  // El sistema real corre en el Docker del equipo, no en el del proyecto.
  const { code, stdout, stderr, error, timedOut } = await runOwned({ command: persona.session_command, shell: true, cwd: root, root, env: machineDockerEnvironment(env), timeoutMs: SESSION_MS });
  const session = stdout.trim();
  if (timedOut) throw failure("PERSONA-SESSION-FAILED", t`la orden que saca la sesión no terminó en ${SESSION_MS / 1000} s`);
  if (code !== 0) throw failure("PERSONA-SESSION-FAILED", t`la orden que saca la sesión falló (código ${code ?? t("ninguno")})${error || stderr.trim() ? `: ${withoutLongWords(error ?? stderr)}` : ""}`);
  if (session.length < SHORTEST) throw failure("PERSONA-SESSION-EMPTY", t("la orden terminó bien y no escribió ninguna sesión en su salida"));
  return session;
}

const folderOf = (root) => join(harnessPaths(root).runtime, "persona");
async function removeLeftBehind(root) {
  for (const name of await readdir(folderOf(root)).catch(() => [])) {
    const path = join(folderOf(root), name);
    const old = await stat(path).then(({ mtimeMs }) => Date.now() - mtimeMs > LEFT_BEHIND_MS, () => false);
    if (old || !hostAlive({ pid: Number.parseInt(name, 10) })) await rm(path, { recursive: true, force: true });
  }
}

/**
 * Corre `use({ file, persona, hide, within })` con una sesión recién sacada, en un
 * fichero que se borra al acabar, también si algo falla o cierran Nilo. Lo que `use`
 * lance sale tapado. Sin el permiso del propietario no corre nada.
 */
export async function withPersonaSession(root, use, { env = process.env } = {}) {
  const persona = await testPersona(root);
  if (!persona) throw failure("PERSONA-NOT-CONFIGURED", t("el proyecto no declara una cuenta de prueba (nilo persona:config --label TEXT --scope TEXT --command TEXT)"));
  await requireCommandAuthorization(root, { ...AUTHORIZATION, command: planText(persona), what: t("entrar en el sistema real con la cuenta de prueba"), env, ...asked(persona) });
  await removeLeftBehind(root);
  const session = await openSession(root, persona, env);
  const { hide, within } = sessionCover(session);
  const folder = join(folderOf(root), `${process.pid}-${randomUUID().slice(0, 8)}`);
  const remove = () => rm(folder, { recursive: true, force: true });
  const unwatch = onTermination(remove, { phase: 2 });
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // Con este final, las protecciones de Nilo ya niegan leerlo.
    const file = join(folder, "sesion.key");
    await writeFile(file, session, { mode: 0o600 });
    return await use({ file, persona, hide, within });
  } catch (error) {
    throw Object.assign(new Error(hide(error.message)), { code: error.code });
  } finally {
    await remove();
    unwatch();
  }
}

/** `nilo persona:check`: saca la sesión, dice que funciona y la borra. No la enseña ni la prueba contra el sistema. */
export async function checkPersona({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  return withPersonaSession(root, async ({ persona: { label, scope } }) => ({ status: "PASS", persona: { label, scope }, note: t("La orden dio una sesión y ya se borró. Que el sistema la acepte lo dice el recorrido.") }), { env });
}
