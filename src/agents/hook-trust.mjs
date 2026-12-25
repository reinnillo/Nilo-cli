import { readFile } from "node:fs/promises";
import { codexHome } from "#agents/codex-rollout";
import { join, resolve, sep } from "node:path";
import { codexProtectionSlots } from "#agents/hooks";
import { t } from "#core/texts";

/**
 * ¿Correrá una CLI los hooks de Nilo en este proyecto? (K1, 22.8.0). Lo decide el
 * propietario en la CLI, no Nilo: en Codex, confiar el proyecto
 * (`[projects.'<ruta>'] trust_level = "trusted"`) y aprobar cada hook en `/hooks`,
 * que queda en `[hooks.state.'<ruta>/.codex/hooks.json:<evento>:<i>:<j>']` con su
 * `trusted_hash` (contrastado con la configuración de Codex 0.159.0). Hasta
 * 22.7.0 Nilo no lo miraba, y con el proyecto ya de confianza `doctor` y el
 * ejecutor del rol decían igual que la protección no estaba contrastada. Nilo
 * nunca escribe esa confianza (X2 de 12.x): sólo la lee.
 *
 * Lo que no se puede comprobar sin la CLI es que el `trusted_hash` siga siendo el
 * de los hooks instalados hoy: si cambian, Codex vuelve a pedir aprobarlos.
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

/**
 * La confianza de Codex en los hooks de Nilo de `root`: `hooks` es `trusted`
 * (proyecto de confianza y los PreToolUse de Nilo aprobados), `untrusted` (falta
 * una de las dos, con el remedio) o `unknown` (sin configuración que leer).
 */
export async function codexHookTrust(root, { env = process.env, platform = process.platform, inspectProtection = codexProtectionSlots } = {}) {
  const config = join(codexHome(env), "config.toml");
  const text = await readFile(config, "utf8").catch(() => null);
  if (text === null) return { hooks: "unknown", config, why: t`no hay configuración de Codex que leer en ${config}`, remedy: REMEDY };
  const tables = tomlTables(text);
  const project = comparable(root, platform);
  const projects = tables.filter(({ keys, values }) => keys[0] === "projects" && keys.length === 2 && typeof values.trust_level === "string"
    && (project === comparable(keys[1], platform) || project.startsWith(`${comparable(keys[1], platform)}${platform === "win32" ? "\\" : sep}`)))
    .sort((a, b) => comparable(b.keys[1], platform).length - comparable(a.keys[1], platform).length);
  const trust = projects[0]?.values.trust_level;
  if (trust === "untrusted") return { hooks: "untrusted", config, project_trusted: false, hooks_approved: null, why: t("el proyecto está marcado como no confiable en Codex"), remedy: REMEDY };
  if (trust !== "trusted") return { hooks: "unknown", config, project_trusted: null, hooks_approved: null, why: t("no se pudo confirmar la confianza del proyecto en la configuración de Codex"), remedy: REMEDY };
  const protection = await inspectProtection(root);
  if (protection.status === "unknown") return { hooks: "unknown", config, project_trusted: true, hooks_approved: null,
    why: t`no se pudo identificar el hook de protección de Nilo: ${protection.why ?? t("configuración no observable")}`, remedy: REMEDY };
  if (protection.status !== "present") return { hooks: "untrusted", config, project_trusted: true, hooks_approved: false,
    why: t("el hook de protección de Nilo falta o su configuración no es válida"), remedy: REMEDY };
  const hooksFile = comparable(join(root, ".codex", "hooks.json"), platform);
  const states = tables.flatMap(({ keys, values }) => {
    if (keys[0] !== "hooks" || keys[1] !== "state" || keys.length !== 3) return [];
    const suffix = /:([a-z_]+):(\d+):(\d+)$/.exec(keys[2]);
    if (!suffix || suffix[1] !== "pre_tool_use" || comparable(keys[2].slice(0, suffix.index), platform) !== hooksFile) return [];
    return protection.slots.some((slot) => slot.entry === Number(suffix[2]) && slot.hook === Number(suffix[3])) ? [values] : [];
  });
  if (states.some((state) => state.enabled !== false && typeof state.trusted_hash === "string" && state.trusted_hash.length)) {
    return { hooks: "trusted", config, project_trusted: true, hooks_approved: true, signature: "unknown",
      why: t("hay una aprobación registrada para el hook de Nilo; no se puede comprobar la firma vigente ni su ejecución") };
  }
  if (states.length && states.every((state) => state.enabled === false)) return { hooks: "untrusted", config, project_trusted: true,
    hooks_approved: false, why: t("la aprobación del hook de protección de Nilo está deshabilitada"), remedy: REMEDY };
  return { hooks: "unknown", config, project_trusted: true, hooks_approved: null,
    why: t("no se pudo confirmar una aprobación del hook de protección de Nilo"), remedy: REMEDY };
}

/** La confianza en los hooks de un proveedor que la necesita para ejecutar un rol, o null si no la necesita. */
export async function observeHookTrust(root, provider, options = {}) {
  return provider === "codex" ? codexHookTrust(root, options) : null;
}
