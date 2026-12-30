import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { readJson } from "#core/json";
import { temporaryCopy } from "#core/cli-entry";
import { containingProject, harnessPaths } from "#core/paths";
import { compareReleases, releaseOfProduct } from "#core/release-order";
import { resolveExecutable, systemRun } from "#core/system";
import { p, t } from "#core/texts";
import { PRODUCT_NAME, RELEASE_LINE, VERSION } from "#core/version";
import { installedProjects } from "#autonomy/installed-projects";
import { sameRoot } from "#autonomy/machine";
import { hubProjects } from "#hub/hub";
import { newerThanInstalled, readUpdateRecord, updateCheckDue, writeUpdateRecord } from "#runtime/update-record";

/**
 * `nilo update` (U2, 1.0.22): Nilo se actualiza desde npm. Pregunta al registro la
 * última versión de `nilo-cli`, la instala en el mismo prefijo que este CLI y dice
 * qué proyectos necesitan `upgrade`; nunca corre `upgrade` por su cuenta.
 *
 * El registro sólo tiene releases de la línea en que empezó el canal (la "1"), así
 * que lo que publica se compara con esta versión dentro de esa línea.
 */

const CLI_ENTRY = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));
const SEMVER = /^\d+\.\d+\.\d+$/;

/** npm como lo lanza el sistema: en Windows, el `npm-cli.js` del shim con node, sin abrir cmd.exe. */
async function systemNpm(args, { env = process.env, platform = process.platform, timeout } = {}) {
  let executable;
  try { executable = await resolveExecutable("npm", env); } catch {
    throw Object.assign(new Error(t("UPDATE-NPM-MISSING: npm no está en el PATH; Nilo se instala y se actualiza con npm (viene con Node.js)")), { code: "UPDATE-NPM-MISSING" });
  }
  if (platform !== "win32" || !/\.cmd$/i.test(executable)) return systemRun(executable, args, { env, timeout });
  return systemRun(process.execPath, [join(dirname(executable), "node_modules", "npm", "bin", "npm-cli.js"), ...args], { env, timeout });
}

const defaults = { npm: systemNpm, node: async (args, { env } = {}) => systemRun(process.execPath, args, { env }) };

/**
 * Dónde está instalado este CLI: `global` con su prefijo (`PREFIJO/lib/node_modules/nilo-cli`
 * en POSIX, `PREFIJO/node_modules/nilo-cli` en Windows), `npx` si corre desde la caché de npx,
 * u `other` (un checkout de las fuentes, un `npm link`).
 */
export function installLocation(entry = CLI_ENTRY, platform = process.platform) {
  const path = platform === "win32" ? win32 : posix;
  const packageRoot = path.dirname(path.dirname(entry));
  if (temporaryCopy(packageRoot)) return { kind: "npx", package_root: packageRoot };
  const modules = path.dirname(packageRoot);
  const other = { kind: "other", package_root: packageRoot };
  if (path.basename(packageRoot) !== PRODUCT_NAME || path.basename(modules) !== "node_modules") return other;
  if (platform === "win32") return { kind: "global", package_root: packageRoot, prefix: path.dirname(modules) };
  const lib = path.dirname(modules);
  return path.basename(lib) === "lib" ? { kind: "global", package_root: packageRoot, prefix: path.dirname(lib) } : other;
}

/** La última versión que publica el registro, o un error que dice por qué no se supo. */
async function registryLatest({ npm, env, timeout }) {
  const result = await npm(["view", PRODUCT_NAME, "version", "--json"], { env, ...(timeout ? { timeout } : {}) });
  if (result.code !== 0) {
    throw Object.assign(new Error(t(p`UPDATE-REGISTRY-UNREACHABLE: npm no pudo consultar ${PRODUCT_NAME} en el registro (¿sin red?): `,
      p`${String(result.stderr || result.stdout).trim().split(/\r?\n/).at(-1) ?? ""}. No se cambió nada`)), { code: "UPDATE-REGISTRY-UNREACHABLE" });
  }
  let latest;
  try { latest = JSON.parse(result.stdout); } catch { latest = String(result.stdout).trim(); }
  if (!SEMVER.test(String(latest))) throw new Error(t`UPDATE-REGISTRY-INVALID: el registro respondió ${JSON.stringify(result.stdout.trim())}, que no es una versión X.Y.Z`);
  return latest;
}

/** `nilo update --check`: la versión instalada, la del registro y si hay una nueva. */
export async function checkUpdate({ env = process.env, npm = defaults.npm } = {}) {
  const latest = await registryLatest({ npm, env });
  const newer = newerThanInstalled(latest);
  return { current: VERSION, latest, update_available: newer,
    ...(newer ? { command: "nilo update --apply", notes: t`las notas de ${latest} van en docs/release-notes.md del paquete; nilo update --apply las muestra` } : {}) };
}

/** Las secciones de las notas posteriores a la versión de antes, tal como las trae el paquete instalado. */
async function notesSince(packageRoot, previous) {
  const text = await readFile(join(packageRoot, "docs", "release-notes.md"), "utf8").catch(() => null);
  if (!text) return null;
  const end = text.search(new RegExp(`^##\\s+${previous.replaceAll(".", "\\.")}(?:\\s|$)`, "m"));
  const start = text.search(/^##\s+\d/m);
  return start < 0 ? null : text.slice(start, end > start ? end : undefined).trim();
}

/** Los proyectos de esta máquina (el actual, los apuntados y los del hub) que siguen en una versión anterior a `version`, y los que ya van por una posterior. */
export async function projectsAround(version, { project = null, env = process.env } = {}) {
  const current = project ? await containingProject(project).catch(() => null) : null;
  const roots = await installedProjects({ others: [...(current ? [current] : []), ...await hubProjects(env).catch(() => [])], env });
  // El de la carpeta donde se lanza, primero.
  if (current) roots.sort((left, right) => Number(sameRoot(right, current)) - Number(sameRoot(left, current)));
  const behind = [], ahead = [];
  for (const root of roots) {
    const manifest = await readJson(harnessPaths(root).manifest).catch(() => null);
    if (!manifest) continue;
    const installed = releaseOfProduct(manifest.product);
    const order = compareReleases(installed, { version, line: RELEASE_LINE });
    if (order > 0) ahead.push({ root, version: installed.version });
    if (order >= 0) continue;
    behind.push({ root, version: installed.version, preview: `nilo upgrade --project ${root}`, apply: `nilo upgrade --project ${root} --apply` });
  }
  return { behind, ahead };
}

/** Instalar es del propietario: una sesión desatendida se niega antes de mirar nada. */
export function assertOwnerUpdates(env = process.env) {
  if (!env[UNATTENDED_ENV]) return;
  throw Object.assign(new Error(t("UPDATE-UNATTENDED: una sesión desatendida no instala versiones de Nilo; instalar es del propietario. ",
    "nilo update --check dice si hay una nueva")), { code: "UPDATE-UNATTENDED" });
}

/** La última línea con algo de lo que dijo un proceso, sin el prefijo de error. */
const lastWord = (result) => String(result.stderr || result.stdout).trim().split(/\r?\n/).at(-1)?.replace(/^ERROR: /, "") ?? "";

/**
 * Pone al día un proyecto y lo comprueba (TR6, 1.7.3). Lo hace otro proceso, que ya
 * es la versión recién instalada: npm la deja en el sitio de ésta, y la que está
 * corriendo no sabe migrar a ella. Un fallo
 * se devuelve, con la orden que lo repite, para que los demás proyectos sigan.
 */
export async function upgradeProject(root, { entry = CLI_ENTRY, env = process.env, node = defaults.node } = {}) {
  const upgraded = await node([entry, "upgrade", "--project", root, "--apply"], { env });
  if (upgraded.code !== 0) return { status: "failed", step: "upgrade", detail: lastWord(upgraded), command: `nilo upgrade --project ${root} --apply` };
  const checked = await node([entry, "validate", "--project", root], { env });
  // Una actualización que cambia los hooks deja sin efecto su aprobación en Codex: quien la pidió se entera aquí (CD1, 1.8.6).
  const approval = (() => { try { return JSON.parse(upgraded.stdout).codex_approval ?? null; } catch { return null; } })();
  if (checked.code === 0) return { status: "updated", ...(approval ? { codex_approval: approval } : {}) };
  let errors = [];
  try { errors = JSON.parse(checked.stdout).errors ?? []; } catch { /* no es un informe: vale su última línea */ }
  return { status: "failed", step: "validate", detail: t`está al día, pero la comprobación falla: ${errors.map((error) => error.message ?? error).join("; ") || lastWord(checked)}`, command: `nilo validate --project ${root}` };
}

/**
 * `nilo update --apply`: instala la última versión en el prefijo de este CLI. Desde
 * npx no instala (dice `npx nilo-cli@latest`); en una sesión desatendida se niega,
 * porque instalar es del propietario. Si npm falla, Nilo no escribe nada.
 */
export async function applyUpdate({ env = process.env, project = null, entry = CLI_ENTRY, platform = process.platform,
  npm = defaults.npm, node = defaults.node } = {}) {
  assertOwnerUpdates(env);
  const check = await checkUpdate({ env, npm });
  if (!check.update_available) return { ...check, applied: false, detail: t`Nilo ${VERSION} es la última versión publicada` };
  const location = installLocation(entry, platform);
  if (location.kind === "npx") {
    return { ...check, applied: false, location, detail: t`este CLI corre desde la caché de npx: usa npx ${PRODUCT_NAME}@latest, que ya trae ${check.latest}` };
  }
  if (location.kind !== "global") {
    throw Object.assign(new Error(t(p`UPDATE-NOT-GLOBAL: este CLI (${location.package_root}) no es una instalación global de npm, así que no hay prefijo que actualizar; `,
      p`instala la versión publicada con npm install -g ${PRODUCT_NAME}`)), { code: "UPDATE-NOT-GLOBAL" });
  }
  const install = await npm(["install", "-g", `${PRODUCT_NAME}@${check.latest}`, "--prefix", location.prefix], { env });
  if (install.code !== 0) {
    throw Object.assign(new Error(t(p`UPDATE-INSTALL-FAILED: npm install -g ${PRODUCT_NAME}@${check.latest} --prefix ${location.prefix} falló: `,
      p`${String(install.stderr || install.stdout).trim().split(/\r?\n/).at(-1) ?? ""}. Nilo no escribió nada; ${VERSION} sigue instalada si npm no llegó a reemplazarla`)),
    { code: "UPDATE-INSTALL-FAILED" });
  }
  const installedEntry = join(location.package_root, "bin", "nilo.mjs");
  const version = await node([installedEntry, "--version"], { env });
  if (version.code !== 0 || version.stdout.trim() !== `Nilo ${check.latest}`) {
    throw Object.assign(new Error(t`UPDATE-VERSION-MISMATCH: tras instalar, ${installedEntry} --version dice ${JSON.stringify(version.stdout.trim() || version.stderr.trim())}, no Nilo ${check.latest}`),
      { code: "UPDATE-VERSION-MISMATCH" });
  }
  return { ...check, applied: true, prefix: location.prefix, installed: check.latest,
    notes: await notesSince(location.package_root, VERSION),
    projects: (await projectsAround(check.latest, { project, env })).behind };
}

/** Lo que espera `--save` al registro: corre separado del hook y no puede quedarse colgado. */
const SAVE_TIMEOUT_MS = 20_000;

/**
 * `nilo update --check --save` (U3, 1.0.22): lo lanza separado `launchUpdateCheck` al
 * abrir sesión, y deja en `NILO_HOME/update.json` la última versión del registro para
 * que se lea sin salir a la red. Consulta como mucho una vez cada 6 h, y sólo
 * si este CLI es una instalación global, la única que `update --apply` puede
 * actualizar: un checkout o npx no tienen aviso que dar. Un fallo también se guarda,
 * con su fecha, para no reintentar en cada sesión de una máquina sin red.
 */
export async function saveUpdateCheck({ env = process.env, entry = CLI_ENTRY, platform = process.platform, now = new Date(), npm = defaults.npm } = {}) {
  const location = installLocation(entry, platform);
  if (location.kind !== "global") return { saved: false, why: t`este CLI no es una instalación global (${location.kind}): no hay aviso que dar` };
  const previous = await readUpdateRecord(env);
  if (!updateCheckDue(previous, now)) return { saved: false, why: t`ya se consultó en las últimas 6 h (${previous.checked_at})`, latest: previous.latest ?? null };
  let record;
  try {
    record = { latest: await registryLatest({ npm, env, timeout: SAVE_TIMEOUT_MS }), checked_at: now.toISOString() };
  } catch (error) {
    record = { latest: previous?.latest ?? null, checked_at: now.toISOString(), error: error.message };
  }
  await writeUpdateRecord(record, env);
  return { saved: true, ...record };
}

/**
 * Lanza esa consulta al abrir una sesión, en Claude y en Codex (AV1, 1.8.0), sin
 * esperarla: lo que sepa lo dirá la sesión siguiente. No arranca nada si no toca o si
 * este CLI no es una instalación que actualizar. Devuelve si la lanzó.
 */
export async function launchUpdateCheck({ env = process.env, entry = CLI_ENTRY, platform = process.platform, start = spawn } = {}) {
  if (installLocation(entry, platform).kind !== "global" || !updateCheckDue(await readUpdateRecord(env))) return false;
  // Sin poder arrancarla no hay aviso, y la sesión abre igual.
  start(process.execPath, [entry, "update", "--check", "--save"], { shell: false, windowsHide: true, detached: true, stdio: "ignore", env: { ...env, NILO_AGENT: "1" } }).on("error", () => {}).unref();
  return true;
}

/** `nilo update [--check] [--save] [--apply]`: sin `--apply` sólo consulta. */
export async function runUpdate({ apply = false, save = false, project = null, env = process.env, ...deps } = {}) {
  if (apply) return applyUpdate({ env, project, ...deps });
  return save ? saveUpdateCheck({ env, ...deps }) : checkUpdate({ env, ...deps });
}
