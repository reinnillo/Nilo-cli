import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { ownerHome } from "#core/paths";
import { p, t } from "#core/texts";

/**
 * Lo que enciende las protecciones de un proyecto (PX2, 1.8.0): los ajustes, los
 * permisos y los hooks de Claude Code, de Codex y de Git. Hasta 1.7.5 el gate
 * cuidaba la copia de los hooks (`.Nilo/hooks/`) y no el sitio que los enciende:
 * con una edición, un agente quitaba el que lo vigila o se daba permisos.
 *
 * Son dos piezas. `isHostProtection` dice qué rutas son, y con ella el gate se las
 * niega a todo subagente y rol. Lo que cambia por otro camino (la terminal) sólo se
 * puede ver después: su huella se guarda fuera del proyecto, en
 * `NILO_HOME/protection/`, y se compara al terminar cada agente y al abrir una
 * sesión. Lo distinto se avisa hasta que el propietario lo da por bueno con
 * `nilo agents:hooks:sync --apply`.
 */

// Sin distinguir mayúsculas: en Windows y macOS `.Claude/Settings.json` es el mismo fichero.
const PROTECTED = [
  /(^|\/)\.claude\/settings[^/]*\.json$/i, /(^|\/)\.claude\/hooks(\/|$)/i, /(^|\/)\.claude\/agents\/nilo-[^/]+\.md$/i,
  /(^|\/)\.codex\/(hooks\.json|config\.toml)$/i, /(^|\/)\.codex\/(hooks|rules)(\/|$)/i, /(^|\/)\.mcp\.json$/i, /(^|\/)\.git\/(hooks(\/|$)|config(\.worktree)?$)/i,
];

export const isHostProtection = (path) => PROTECTED.some((pattern) => pattern.test(path));

/** Los comandos de Nilo que quitan o reescriben esas protecciones: son de la sesión del propietario, no de un agente que trabaja una unit. */
export const PROTECTION_COMMANDS = Object.freeze(["agents:integration", "agents:hooks:sync", "upgrade", "uninstall"]);
const PROTECTION_ORDER = new RegExp(`\\bnilo(?:\\.mjs|\\.cmd)?["']?\\s+(${PROTECTION_COMMANDS.join("|")})(?![\\w:-])`);
export const protectionOrder = (command) => PROTECTION_ORDER.exec(command)?.[1] ?? null;
export const protectionOrderProblem = (command) => t`AGENT-PROTECTION: nilo ${command} cambia los hooks y permisos que vigilan a los agentes, y sólo lo corre la sesión del propietario. Si tu tarea lo necesita, dilo en tu entrega`;

/** Los permisos que lo abren todo. Los demás los añade el propio anfitrión cada vez que el propietario responde «no volver a preguntar». */
const OPENS_ALL = /^(\*|(Bash|PowerShell|Edit|Write|MultiEdit|WebFetch|Read|Agent|Task)(\(\s*[*:]*\s*\))?)$/;
/** Lo que Claude Code escribe solo en sus ajustes, sin que cambie quién vigila. */
const HOST_WRITES = new Set(["model", "effortLevel", "outputStyle", "enabledMcpjsonServers", "disabledMcpjsonServers", "$schema"]);
/** Las claves de la configuración de un repositorio con las que git ejecuta un programa. */
const GIT_RUNS = /^\s*(hookspath|fsmonitor|sshcommand|gitproxy|askpass|pager|editor|path)\s*=/i;

/** Lo que de un fichero cuenta como protección, en texto; `null` si no existe. */
async function meaning(root, path) {
  const text = await readFile(join(root, path), "utf8").catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; });
  if (text === null) return null;
  if (path === ".git/config") return text.split(/\r?\n/).filter((line) => GIT_RUNS.test(line)).map((line) => line.trim()).join("\n");
  if (!path.startsWith(".claude/settings")) return text;
  let document;
  try { document = JSON.parse(text); } catch { return text; }
  const { permissions = {}, ...rest } = document;
  const { allow = [], additionalDirectories: _directories, ...limits } = permissions;
  return canonicalJson({ ...Object.fromEntries(Object.entries(rest).filter(([key]) => !HOST_WRITES.has(key))), permissions: { ...limits, open: allow.filter((rule) => OPENS_ALL.test(rule)).sort() } });
}

const FILES = [".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json", ".codex/config.toml", ".mcp.json", ".git/config"];
const FOLDERS = [".claude/hooks", ".codex/hooks", ".codex/rules", ".git/hooks"];
/** Desde 1.8.6 (CD3). Una huella anterior no la miraba: lo que ya hubiera ahí se toma como estaba, no como un cambio. */
const LATER_FOLDER = ".codex/rules";

/** La huella de cada fichero de protección que existe en el proyecto. */
async function fingerprints(root) {
  const inside = await Promise.all(FOLDERS.map(async (folder) => (await readdir(join(root, folder), { recursive: true, withFileTypes: true })
    .catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return []; throw error; }))
    .filter((entry) => !entry.isDirectory() && !entry.name.endsWith(".sample")).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/"))));
  const found = await Promise.all([...FILES, ...inside.flat()].map(async (path) => [path, await meaning(root, path)]));
  // Una configuración de git que no ejecuta nada cuenta igual que si no estuviera.
  return Object.fromEntries(found.filter(([, text]) => text !== null && text !== "").map(([path, text]) => [path, sha256(text)]));
}

const recordPath = (root, env) => join(ownerHome(env), "protection", `${sha256(root).slice(0, 24)}.json`);
const readRecord = (root, env) => readJson(recordPath(root, env)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });

async function update(root, env, change) {
  return withLock(join(ownerHome(env), "locks"), `protection-${sha256(root).slice(0, 24)}`, async () => {
    const before = await readRecord(root, env);
    const { record, result } = await change(before);
    if (canonicalJson(record) !== canonicalJson(before)) await writeJsonAtomic(recordPath(root, env), record);
    return result;
  });
}

function compare(record, now, seen) {
  const at = new Date().toISOString();
  const unseen = (path) => !record.folders?.includes(LATER_FOLDER) && path.startsWith(`${LATER_FOLDER}/`);
  const changes = [...new Set([...Object.keys(record.files), ...Object.keys(now)])].filter((path) => record.files[path] !== now[path] && !unseen(path)).sort()
    .map((path) => ({ path, change: !now[path] ? "borrado" : record.files[path] ? "cambiado" : "nuevo", seen_at: at, ...(record.edits?.[path] ? { session: record.edits[path] } : { seen }) }));
  // Un mismo fichero que vuelve a cambiar no se avisa dos veces; que cambie por fuera pesa más que la edición de la sesión.
  const kept = record.changes.filter((entry) => !changes.some((change) => change.path === entry.path && (change.seen || entry.session)));
  const fresh = changes.filter((change) => !kept.some((entry) => entry.path === change.path));
  return { record: { ...record, files: now, folders: FOLDERS, edits: {}, changes: [...kept, ...fresh] }, result: fresh };
}

/**
 * Compara las protecciones con las de la última vez y apunta lo que cambió.
 * `seen` dice cuándo se vio (qué agente terminaba). La primera vez sólo toma la huella.
 */
export async function checkProtection(root, { seen, env = process.env } = {}) {
  const now = await fingerprints(root);
  return update(root, env, (record) => (record ? compare(record, now, seen) : { record: { project: root, files: now, folders: FOLDERS, edits: {}, changes: [] }, result: [] }));
}

/** La sesión principal va a editar `path`, que puede: su cambio se cuenta como suyo y no como venido de fuera. */
export async function noteSessionEdit(root, path, sessionId, { env = process.env } = {}) {
  await update(root, env, (record) => ({ record: record && { ...record, edits: { ...record.edits, [path]: sessionId ?? t("sesión") } }, result: null }));
}

/**
 * Corre `write`, con el que Nilo cambia él mismo una protección. Antes apunta lo
 * que ya hubiera cambiado por fuera, para que reponer lo de Nilo no borre su rastro.
 */
export async function changingProtection(root, write, { env = process.env } = {}) {
  await checkProtection(root, { seen: t("antes de que Nilo escribiera los suyos"), env });
  const result = await write();
  const now = await fingerprints(root);
  await update(root, env, (record) => ({ record: { ...record, project: root, files: now, folders: FOLDERS, edits: {}, changes: record?.changes ?? [] }, result: null }));
  return result;
}

/**
 * Lo que revisa quien sólo mira: compara y dice lo que cambió. Desde el encierro de Codex no se puede apuntar fuera del
 * proyecto (CD3, 1.8.6): entonces lo dice igual, y lo apuntará quien pueda.
 */
export async function reviewProtection(root, { seen, env = process.env } = {}) {
  try { await checkProtection(root, { seen, env }); } catch (error) {
    if (!["EPERM", "EACCES", "EROFS"].includes(error.code)) throw error;
    const record = await readRecord(root, env);
    const changes = record ? compare(record, await fingerprints(root), seen).record.changes : [];
    return { outside: changes.filter((entry) => entry.seen), session: changes.filter((entry) => entry.session) };
  }
  return pendingProtection(root, { env });
}

/** El propietario da por bueno lo que hay. */
export async function acceptProtection(root, { env = process.env } = {}) {
  const now = await fingerprints(root);
  await update(root, env, () => ({ record: { project: root, files: now, folders: FOLDERS, edits: {}, changes: [] }, result: null }));
}

/** Lo que cambió y nadie dio por bueno: por fuera de Nilo (`outside`) y desde una sesión (`session`). */
export async function pendingProtection(root, { env = process.env } = {}) {
  const changes = (await readRecord(root, env))?.changes ?? [];
  return { outside: changes.filter((entry) => entry.seen), session: changes.filter((entry) => entry.session) };
}

const CHANGE = Object.freeze({ borrado: () => t("borrado"), cambiado: () => t("cambiado"), nuevo: () => t("nuevo") });
export const PROTECTION_REMEDY = "nilo agents:hooks:sync --apply";
export const describeProtection = (changes) => changes.map(({ path, change, seen, session, seen_at: at }) => t`${path} (${CHANGE[change]?.() ?? change}, visto ${seen ?? t`en la sesión ${session}`}, ${at.slice(0, 16).replace("T", " ")} UTC)`).join("; ");

/** Lo que se le dice a la sesión, o `null`. */
export async function protectionNotice(root, options) {
  const { outside } = await pendingProtection(root, options);
  if (!outside.length) return null;
  return t(p`Algo cambió por fuera de Nilo los permisos o hooks que vigilan a los agentes de este proyecto: ${describeProtection(outside)}. Enséñaselo al propietario antes de seguir. `,
    p`Si lo reconoce, ${PROTECTION_REMEDY} lo da por bueno y repone los de Nilo; si no, hay que devolverlo a como estaba.`);
}
