import { mkdir, readFile, writeFile } from "node:fs/promises";
import { codexHome } from "#agents/codex-rollout";
import { dirname, join, resolve, sep } from "node:path";
import { askCodexHooks, codexSessionOf } from "#agents/codex-host";
import { agentPaths } from "#agents/delegation-store";
import { installedCodexHooks } from "#agents/hooks";
import { EXTERNAL_ENV } from "#agents/roles";
import { sha256 } from "#core/json";
import { exists } from "#core/paths";
import { t } from "#core/texts";

/**
 * ¿Correrá una CLI los hooks de Nilo en este proyecto? (K1, 22.8.0). Lo decide el
 * propietario en la CLI, no Nilo: en Codex, confiar el proyecto y aprobar cada
 * hook en `/hooks`. Nilo nunca escribe esa confianza (X2 de 12.x).
 *
 * Quien lo sabe es Codex, y se le pregunta (CD1, 1.8.6): `hooks/list` dice de cada
 * hook si está aprobado tal como es hoy. Hasta 1.8.5 se deducía de su
 * `config.toml`, que no distingue una aprobación vieja de una vigente. Ese camino
 * queda para el Codex que no contesta, y nunca da la protección por comprobada
 * (`verified: false`).
 */

const REMEDY = t("confía el proyecto en Codex y aprueba los hooks de Nilo en su /hooks, una vez y por el propietario: Nilo no escribe esa confianza");

/** Las claves de un encabezado de tabla TOML, con sus comillas resueltas: `projects.'C:\x'` → `["projects", "C:\\x"]`. */
function headerKeys(header) {
  const keys = [];
  let index = 0;
  while (index < header.length) {
    const char = header[index];
    if (char === "." || char === " ") { index += 1; continue; }
    if (char === "'" || char === "\"") {
      const close = header.indexOf(char, index + 1);
      keys.push(header.slice(index + 1, close === -1 ? undefined : close));
      index = close === -1 ? header.length : close + 1;
    } else {
      const end = header.slice(index).search(/[.\s]/);
      keys.push(end === -1 ? header.slice(index) : header.slice(index, index + end));
      index = end === -1 ? header.length : index + end;
    }
  }
  return keys;
}

/** Un valor TOML sencillo: texto entre comillas, booleano o número. Lo demás, su texto. */
function scalar(raw) {
  const value = raw.replace(/\s+#.*$/, "").trim();
  if (/^".*"$/.test(value) || /^'.*'$/.test(value)) return value.slice(1, -1);
  if (value === "true" || value === "false") return value === "true";
  return Number.isFinite(Number(value)) ? Number(value) : value;
}

/** Las tablas de un TOML con sus claves sencillas: `[{ keys, values }]`. Basta para leer lo que decide la confianza. */
export function tomlTables(text) {
  const tables = [{ keys: [], values: {} }];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const header = /^\s*\[([^[\]]+)\]\s*$/.exec(line);
    if (header) { tables.push({ keys: headerKeys(header[1].trim()), values: {} }); continue; }
    const pair = /^\s*([A-Za-z0-9_-]+|"[^"]*"|'[^']*')\s*=\s*(.+)$/.exec(line);
    if (pair) tables.at(-1).values[pair[1].replace(/^["']|["']$/g, "")] = scalar(pair[2]);
  }
  return tables;
}

/** Una ruta tal como la compara la CLI en esta plataforma: en Windows, sin distinguir mayúsculas ni barras. */
const comparable = (path, platform) => (platform === "win32" ? resolve(path).replaceAll("/", "\\").toLowerCase() : resolve(path));

/** Lo que su configuración decide sobre `root`: si confía en él (`null`: nunca se le dijo) y qué guardó de cada hook del proyecto. */
async function codexConfiguration(root, { env, platform }) {
  const config = join(codexHome(env), "config.toml");
  const text = await readFile(config, "utf8").catch(() => null);
  if (text === null) return { config, readable: false, trusted: null, states: [] };
  const tables = tomlTables(text);
  const project = comparable(root, platform);
  const projects = tables.filter(({ keys, values }) => keys[0] === "projects" && keys.length === 2 && typeof values.trust_level === "string"
    && (project === comparable(keys[1], platform) || project.startsWith(`${comparable(keys[1], platform)}${platform === "win32" ? "\\" : sep}`)))
    .sort((a, b) => comparable(b.keys[1], platform).length - comparable(a.keys[1], platform).length);
  const trust = projects[0]?.values.trust_level;
  const hooksFile = comparable(join(root, ".codex", "hooks.json"), platform);
  const states = tables.flatMap(({ keys, values }) => {
    if (keys[0] !== "hooks" || keys[1] !== "state" || keys.length !== 3) return [];
    const suffix = /:([a-z_]+):(\d+):(\d+)$/.exec(keys[2]);
    return suffix && comparable(keys[2].slice(0, suffix.index), platform) === hooksFile
      ? [{ event: suffix[1], entry: Number(suffix[2]), hook: Number(suffix[3]), ...values }] : [];
  });
  return { config, readable: true, trusted: trust === "trusted" ? true : trust === "untrusted" ? false : null, states };
}

/** De qué depende la respuesta de Codex: mientras no cambie, la que dio sigue valiendo sin volver a arrancarlo. */
async function trustStamp(root, { trusted, states }) {
  const hooks = await readFile(join(root, ".codex", "hooks.json"), "utf8").catch(() => "");
  return sha256({ trusted, states, hooks: sha256(hooks) });
}

/**
 * La confianza de Codex en los hooks de Nilo de `root` según su configuración, sin
 * arrancarlo: `hooks` es `trusted` (proyecto de confianza y una aprobación
 * registrada para el que protege), `untrusted` (falta una de las dos, con el
 * remedio) o `unknown` (sin configuración que leer). Nunca sabe si lo aprobado es
 * lo de hoy.
 */
export async function codexHookTrust(root, { env = process.env, platform = process.platform, inspect = installedCodexHooks } = {}) {
  const { config, readable, trusted, states } = await codexConfiguration(root, { env, platform });
  const said = (hooks, why, more = {}) => ({ hooks, verified: false, config, ...more, why, ...(hooks === "trusted" ? {} : { remedy: REMEDY }) });
  if (!readable) return said("unknown", t`no hay configuración de Codex que leer en ${config}`);
  if (trusted === false) return said("untrusted", t("el proyecto está marcado como no confiable en Codex"), { project_trusted: false, hooks_approved: null });
  if (trusted === null) return said("unknown", t("no se pudo confirmar la confianza del proyecto en la configuración de Codex"), { project_trusted: null, hooks_approved: null });
  const installed = await inspect(root);
  if (installed.status === "unknown") return said("unknown", t`no se pudo identificar el hook de protección de Nilo: ${installed.why ?? t("configuración no observable")}`, { project_trusted: true, hooks_approved: null });
  if (installed.status !== "present") return said("untrusted", t("el hook de protección de Nilo falta o su configuración no es válida"), { project_trusted: true, hooks_approved: false });
  const slots = installed.hooks.filter((hook) => hook.protects).flatMap((hook) => hook.slots);
  const own = states.filter((state) => state.event === "pre_tool_use" && slots.some((slot) => slot.entry === state.entry && slot.hook === state.hook));
  if (own.some((state) => state.enabled !== false && typeof state.trusted_hash === "string" && state.trusted_hash.length)) {
    return said("trusted", t("hay una aprobación registrada para el hook de Nilo; no se puede comprobar la firma vigente ni su ejecución"), { project_trusted: true, hooks_approved: true });
  }
  if (own.length && own.every((state) => state.enabled === false)) return said("untrusted", t("la aprobación del hook de protección de Nilo está deshabilitada"), { project_trusted: true, hooks_approved: false });
  return said("unknown", t("no se pudo confirmar una aprobación del hook de protección de Nilo"), { project_trusted: true, hooks_approved: null });
}

const APPROVED = ["trusted", "managed"];

/** Lo que Codex contesta de los hooks de Nilo, o `null` si no contesta. `pending` son los que no protegen y siguen sin aprobar. */
async function answeredTrust(root, { env, platform, ask }) {
  const [listed, installed, configuration] = await Promise.all([ask(root, { env }), installedCodexHooks(root), codexConfiguration(root, { env, platform })]);
  if (!listed || installed.status === "unknown") return null;
  const { config, trusted } = configuration;
  const found = installed.hooks.map((hook) => ({ ...hook, seen: listed.find((entry) => entry.command === hook.command && entry.eventName?.toLowerCase() === hook.event.toLowerCase()) ?? null }));
  const guard = found.find((hook) => hook.protects)?.seen ?? null;
  const said = (hooks, why, more) => ({ hooks, verified: true, config, ...more, why, ...(hooks === "trusted" && !more.pending ? {} : { remedy: REMEDY }) });
  const stamp = await trustStamp(root, configuration);
  if (installed.status !== "present") return said("untrusted", t("el hook de protección de Nilo falta o su configuración no es válida"), { project_trusted: trusted, hooks_approved: false, stamp });
  if (!guard) {
    return said("untrusted", trusted === null ? t("Codex aún no tiene este proyecto como de confianza, y hasta entonces trabaja en él sin los hooks de Nilo")
      : trusted ? t("Codex no carga los hooks de este proyecto") : t("el proyecto está marcado como no confiable en Codex"), { project_trusted: trusted, hooks_approved: null, stamp });
  }
  const known = { project_trusted: true, stamp };
  if (guard.enabled === false) return said("untrusted", t("el hook de protección de Nilo está desactivado en Codex"), { ...known, hooks_approved: false });
  if (guard.trustStatus === "modified") return said("untrusted", t("los hooks de Nilo cambiaron después de aprobarlos, y Codex no los corre hasta que se aprueben otra vez"), { ...known, hooks_approved: false });
  if (!APPROVED.includes(guard.trustStatus)) return said("untrusted", t("los hooks de Nilo están sin aprobar, y Codex trabaja sin ellos"), { ...known, hooks_approved: false });
  const pending = [...new Set(found.filter(({ seen }) => !seen || seen.enabled === false || !APPROVED.includes(seen.trustStatus)).map((hook) => hook.event))];
  return pending.length ? said("trusted", t`la protección de Nilo está aprobada, pero Codex no corre todos sus hooks: faltan ${pending.join(", ")}`, { ...known, hooks_approved: true, pending })
    : said("trusted", t("protegido: Codex confirma que los hooks de Nilo están aprobados tal como son hoy"), { ...known, hooks_approved: true });
}

/** La confianza en los hooks de un proveedor que la necesita para ejecutar un rol, preguntada a su CLI, o null si no la necesita. */
export async function observeHookTrust(root, provider, { env = process.env, platform = process.platform, ask = askCodexHooks } = {}) {
  if (provider !== "codex") return null;
  return await answeredTrust(root, { env, platform, ask }) ?? codexHookTrust(root, { env, platform });
}

/** Lo mismo sin arrancar la CLI, para `next` y quien decide desde un hook: lo que contestó, mientras nada de lo que depende haya cambiado. */
export async function rememberedHookTrust(root, provider, last, { env = process.env, platform = process.platform } = {}) {
  if (provider !== "codex") return null;
  if (last?.verified && last.stamp === await trustStamp(root, await codexConfiguration(root, { env, platform }))) return last;
  return codexHookTrust(root, { env, platform });
}

/** Lo que el propietario tiene que hacer para que Codex trabaje protegido aquí, o `null` si no falta nada o no se sabe. */
export async function codexApprovalNotice(root, options = {}) {
  const trust = await observeHookTrust(root, "codex", options);
  return trust.verified && trust.remedy ? t`Codex: ${trust.why}. Ábrelo en una terminal en esta carpeta, acepta que confías en ella y aprueba los hooks de Nilo con /hooks.` : null;
}

/**
 * Una conversación de Codex que ningún hook abrió trabaja sin protección, y quien debería avisar es justo lo que no corre (CD1,
 * 1.8.6): lo nota la primera orden de Nilo que lanza, y lo dice una vez. Los subagentes cuentan con la conversación que los abrió.
 */
export async function unprotectedCodexSession(root, { env = process.env } = {}) {
  const thread = env.CODEX_THREAD_ID;
  if (!thread || !/^[A-Za-z0-9._-]+$/.test(thread) || env[EXTERNAL_ENV]) return null;
  const { sessions } = agentPaths(root);
  const recorded = (id) => exists(join(sessions, `${id}.json`));
  if (await recorded(thread)) return null;
  const session = await codexSessionOf(thread, env);
  if (session !== thread && await recorded(session)) return null;
  const told = join(dirname(sessions), "codex-unprotected", session);
  if (await exists(told)) return null;
  try { await mkdir(dirname(told), { recursive: true }); await writeFile(told, `${new Date().toISOString()}\n`); } catch { /* sin poder apuntarlo se repite: mejor dos veces que ninguna */ }
  return t("NILO-CODEX-UNPROTECTED: esta conversación de Codex trabaja sin las protecciones de Nilo: ningún hook suyo la abrió. Díselo ya al propietario: tiene que abrir Codex en una terminal en esta carpeta, aceptar que confía en ella, aprobar los hooks de Nilo con /hooks y empezar otra conversación.");
}
