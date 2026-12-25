import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { exists, resolveInstallTarget } from "#core/paths";
import { t } from "#core/texts";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { NODE_REQUIREMENT, fixedCommandRunner, inspectEnvironment } from "#install/environment";
import { AGENT_PROVIDERS, FIRST_REQUEST, guidedProviders, providerOfKind } from "#install/agent-providers";
import { RELEASE_LINE, VERSION } from "#core/version";
import { agentIntegrationFiles } from "#agents/hooks";
import { applyUpgradePlan, planUpgrade } from "#install/migrations";
import { compareReleases, releaseOfProduct } from "#core/release-order";

async function guidedRunner(executable, args) {
  const direct = await fixedCommandRunner(executable, args);
  if (direct.available || process.platform !== "win32" || !["npm", "codex", "claude", "nilo"].includes(executable)) return direct;
  // npm and some agent installations expose only a .cmd shim on Windows. The
  // command and arguments are constants, never values supplied by the UI.
  const { failure: _, ...shim } = await fixedCommandRunner(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `${executable}.cmd --version`]);
  return shim; // cmd arranca siempre: que falle suele ser que el .cmd no está.
}

async function probeSession(id) {
  const { command, sessionArgs } = providerOfKind(id, "cli");
  const attempt = (executable, commandArgs) => new Promise((resolve) => {
    const child = spawn(executable, commandArgs, { windowsHide: true, stdio: "ignore", env: process.env });
    const timer = setTimeout(() => { child.kill(); resolve("unknown"); }, 8000);
    child.once("error", () => { clearTimeout(timer); resolve("unavailable"); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code === 0 ? "credentials-present" : "unknown"); });
  });
  const direct = await attempt(command, [...sessionArgs]);
  if (direct !== "unavailable" || process.platform !== "win32") return direct === "unavailable" ? "unknown" : direct;
  // Sólo llegan a cmd constantes de AGENT_PROVIDERS; nada que venga de la interfaz.
  return attempt(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `${command}.cmd ${sessionArgs.join(" ")}`]);
}

/**
 * ¿Está instalada una app de escritorio? En Windows registra su esquema de enlaces
 * (`HKCR\<protocolo>`, que reúne el del usuario y el del equipo). Sólo llegan aquí
 * constantes de AGENT_PROVIDERS.
 */
async function probeApp(protocol, { platform = process.platform } = {}) {
  if (platform !== "win32") return false;
  return new Promise((resolve) => {
    const child = spawn("reg.exe", ["query", `HKCR\\${protocol}`, "/ve"], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 8000);
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

export async function inspectGuidedRequirements({ runner = guidedRunner, sessionProbe = probeSession, appProbe = probeApp, platform = process.platform } = {}) {
  const environment = await inspectEnvironment({ runner });
  const providers = guidedProviders(platform);
  const seen = (found) => ({ state: found.available ? "available" : found.failure ? "broken" : "missing", version: found.version ?? null, ...(found.failure ? { failure: found.failure } : {}) });
  const tool = async (id) => {
    const found = await runner(id, ["--version"]);
    return [id, seen(found)];
  };
  const agent = async (provider) => {
    // Una app trae su agente y su cuenta: se detecta su instalación; su sesión no se puede comprobar desde fuera.
    if (provider.kind === "app") return [provider.id, { state: (await appProbe(provider.protocol, { platform })) ? "available" : "missing", version: null, session: "unverifiable" }];
    const found = await runner(provider.command, ["--version"]);
    return [provider.id, { ...seen(found),
      session: found.available ? await sessionProbe(provider.id) : "unknown" }];
  };
  const results = await Promise.all([tool("npm"), tool("nilo"), ...providers.map(agent)]);
  return { platform, requiredNiloVersion: VERSION, nodeRequirement: NODE_REQUIREMENT, firstRequest: FIRST_REQUEST,
    providers: providers.map(({ id, label, kind }) => ({ id, label, kind })),
    node: environment.tools.node, git: environment.tools.git, ...Object.fromEntries(results) };
}

export const INSTALLER_PACKAGE_ENV = "NILO_INSTALLER_PACKAGE";

function invalidPackage(message) {
  const error = new Error(message);
  error.code = "NILO_INSTALLER_PACKAGE_INVALID";
  return error;
}

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * De dónde instala Nilo el instalador: el paquete oficial de npm, o el tarball de
 * la release (`NILO_INSTALLER_PACKAGE`), para recorrer el flujo en un equipo limpio
 * antes de publicar. El tarball tiene que ser el de esta versión y coincidir con su
 * `.sha256`, que es la huella que después se publica.
 */
export async function guidedCliSource({ env = process.env, version = VERSION } = {}) {
  const path = env[INSTALLER_PACKAGE_ENV];
  if (!path) return { kind: "registry", spec: `nilo-cli@${version}` };
  const expectedName = `nilo-cli-${version}.tgz`;
  if (!isAbsolute(path) || basename(path) !== expectedName) throw invalidPackage(t`${INSTALLER_PACKAGE_ENV} debe ser la ruta absoluta de ${expectedName}`);
  if (/["%!\r\n]/.test(path)) throw invalidPackage(t`${INSTALLER_PACKAGE_ENV} contiene caracteres no admitidos en la ruta`);
  let recorded;
  try { recorded = (await readFile(`${path}.sha256`, "utf8")).trim().split(/\s+/)[0]?.toLowerCase(); }
  catch (error) { if (error.code === "ENOENT") throw invalidPackage(t`Falta ${expectedName}.sha256 junto al paquete`); throw error; }
  let actual;
  try { actual = await fileSha256(path); }
  catch (error) { if (error.code === "ENOENT") throw invalidPackage(t`No existe ${path}`); throw error; }
  if (recorded !== actual) throw invalidPackage(t`${expectedName} no coincide con su huella SHA-256`);
  return { kind: "tarball", spec: path, sha256: actual };
}

/** La orden de npm para una fuente ya validada; en Windows pasa por cmd con la ruta entre comillas. */
// Lo único que la instalación guiada instala con npm: Nilo en su versión, o el paquete oficial de un agente.
const AGENT_PACKAGES = new Set(Object.values(AGENT_PROVIDERS).flatMap((provider) => provider.npmPackage ? [provider.npmPackage] : []));

export function npmInstallCommand(source, { platform = process.platform, comSpec = process.env.ComSpec } = {}) {
  const agent = source.kind === "agent" && AGENT_PACKAGES.has(source.spec);
  if (!agent && (source.kind === "registry" ? !/^nilo-cli@\d+\.\d+\.\d+$/.test(source.spec) : source.kind !== "tarball")) throw invalidPackage(t("Fuente de Nilo inválida"));
  // Nilo no necesita scripts de instalación; los agentes sí (su guía oficial los ejecuta).
  const args = ["install", "--global", ...(agent ? [] : ["--ignore-scripts"]), "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/", source.spec];
  if (platform !== "win32") return { command: "npm", args, options: {} };
  const quoted = args.map((arg) => /\s/.test(arg) ? `"${arg}"` : arg).join(" ");
  return { command: comSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"npm.cmd ${quoted}"`], options: { windowsVerbatimArguments: true } };
}

async function runNpmInstall(source) {
  const { command, args, options } = npmInstallCommand(source);
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true, stdio: "ignore", env: process.env });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(t`npm no pudo terminar la instalación (código ${code}); revisa tu conexión a internet y vuelve a intentarlo`)));
  });
}

/** Sólo se llama tras la confirmación explícita de la instalación global. */
export async function installGuidedCli({ source, env = process.env, runInstall = runNpmInstall, runner = guidedRunner } = {}) {
  const resolved = await guidedCliSource({ env });
  // La fuente confirmada tiene que seguir siendo la misma al instalar.
  if (source && (source.kind !== resolved.kind || source.spec !== resolved.spec || source.sha256 !== resolved.sha256)) throw invalidPackage(t("El paquete de Nilo cambió desde la confirmación; vuelve a intentarlo"));
  await runInstall(resolved);
  const found = await runner("nilo", ["--version"]);
  if (!found.available || found.version !== VERSION) throw new Error(t("No se pudo verificar el comando Nilo recién instalado; revisa el PATH y vuelve a comprobar"));
  return { version: found.version };
}

/** Instala el CLI oficial del agente con npm, tras la confirmación explícita, y comprueba que responde. */
export async function installAgentCli(id, { runInstall = runNpmInstall, runner = guidedRunner } = {}) {
  const provider = providerOfKind(id, "cli");
  await runInstall({ kind: "agent", spec: provider.npmPackage });
  const found = await runner(provider.command, ["--version"]);
  if (!found.available) throw new Error(t`No se pudo comprobar ${provider.label} recién instalado; pulsa «Comprobar de nuevo» o cierra y vuelve a abrir el instalador`);
  return { version: found.version ?? null };
}

const digest = (value) => createHash("sha256").update(value).digest("hex");

async function assertCompatibleInstallation(root) {
  if (!(await exists(join(root, ".Nilo", "config.json")))) return "install";
  let manifest;
  try { manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
  const product = manifest?.product;
  if (!product?.version) {
    const error = new Error(t("El proyecto lo preparó otra versión de Nilo o no se puede verificar; debe revisarse y actualizarse antes de continuar"));
    error.code = "NILO_EXISTING_VERSION";
    throw error;
  }
  const order = compareReleases(releaseOfProduct(product), { version: VERSION, line: RELEASE_LINE });
  if (order > 0) {
    const error = new Error(t("El proyecto usa una versión de Nilo posterior a este instalador"));
    error.code = "NILO_EXISTING_VERSION";
    throw error;
  }
  return order < 0 ? "upgrade" : "install";
}

/** La aprobación incluye datos conservados, archivos previstos y el árbol de estado completo. */
async function upgradeSnapshot(plan) {
  const records = new Map();
  const root = await realpath(plan.project);
  const within = (path) => { const child = relative(root, path); return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child); };
  const checkPath = async (path) => {
    if (!within(path)) throw new Error(t`La actualización apunta fuera del proyecto: ${path}`);
    let current = path;
    while (true) {
      try { await lstat(current); break; }
      catch (error) { if (error.code !== "ENOENT") throw error; const parent = dirname(current); if (parent === current) throw error; current = parent; }
    }
    if (!within(await realpath(current))) throw new Error(t`Un enlace apunta fuera del proyecto: ${path}`);
  };
  const file = async (path) => {
    await checkPath(path);
    let stat;
    try { stat = await lstat(path); } catch (error) { if (error.code === "ENOENT") { records.set(path, null); return; } throw error; }
    if (stat.isSymbolicLink()) throw new Error(t`No se puede revisar una actualización con enlaces en ${path}`);
    if (!stat.isFile()) throw new Error(t`No es un archivo verificable: ${path}`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    records.set(path, hash.digest("hex"));
  };
  const tree = async (directory) => {
    await checkPath(directory);
    let stat;
    try { stat = await lstat(directory); } catch (error) { if (error.code === "ENOENT") { records.set(directory, null); return; } throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(t`No es una carpeta verificable: ${directory}`);
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    records.set(directory, entries.map((entry) => entry.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await tree(path); else await file(path);
    }
  };
  const roots = [...new Set([plan.project, ...(plan._services ?? []), ...plan.actions.map((action) => action.root)])];
  for (const candidate of roots) {
    await checkPath(candidate);
    await tree(join(candidate, ".Nilo"));
    for (const path of await agentIntegrationFiles(candidate)) await file(path);
  }
  for (const action of plan.actions) await file(join(action.root, action.path));
  for (const entry of plan._preserved ?? []) await file(entry.path);
  return digest(JSON.stringify([...records.entries()].sort(([a], [b]) => a.localeCompare(b))));
}

function upgradeShape(plan) {
  return digest(JSON.stringify({ actions: plan.actions.map(({ root, path, action, before_sha256, kind }) => ({ root, path, action, before_sha256, kind })),
    queue: plan.queue_snapshot, services: plan._services }));
}

async function fingerprint(plan) {
  const files = [];
  for (const action of plan.actions) {
    let current;
    try { current = digest(await readFile(action.path)); }
    catch (error) { if (error.code !== "ENOENT") throw error; current = null; }
    files.push({ path: action.relativePath, action: action.action, current,
      content: action.content === undefined ? null : digest(action.content), entries: action.entries ?? null });
  }
  for (const path of await agentIntegrationFiles(plan.root)) {
    let current;
    try { current = digest(await readFile(path)); }
    catch (error) { if (error.code !== "ENOENT") throw error; current = null; }
    files.push({ path: relative(plan.root, path), current });
  }
  return digest(JSON.stringify({ root: plan.root, scm: plan.scm, files }));
}

/** Mantiene el plan en el proceso privilegiado; la interfaz sólo recibe un resumen. */
export function createGuidedInstall({ apply = applyInstallPlan, env = process.env } = {}) {
  let pending = null;
  let busy = false;
  let generation = 0;
  return {
    async preview({ project, scm } = {}) {
      if (busy) throw new Error(t("Hay una preparación en curso"));
      pending = null;
      if (typeof project !== "string" || !project.trim()) throw new Error(t("Elige una carpeta de proyecto"));
      busy = true;
      const started = ++generation;
      try {
        const target = await resolveInstallTarget(project, scm);
        const operation = await assertCompatibleInstallation(target.root);
        if (operation === "upgrade") {
          const first = await planUpgrade({ project: target.root, env });
          const before = await upgradeSnapshot(first);
          const plan = await planUpgrade({ project: target.root, env });
          const after = await upgradeSnapshot(plan);
          if (before !== after || upgradeShape(first) !== upgradeShape(plan)) throw new Error(t("El proyecto cambió; vuelve a revisar el plan"));
          if (started !== generation) throw new Error(t("La revisión del plan fue cancelada"));
          pending = { operation, plan, signature: after };
          return { operation, root: plan.project, projectName: plan.project, scm: target.scm,
            actions: plan.actions.filter((action) => action.action !== "noop").map((action) => ({ path: relative(plan.project, join(action.root, action.path)).replaceAll("\\", "/"), action: action.action })),
            integrationFiles: (await agentIntegrationFiles(plan.project)).map((path) => relative(plan.project, path).replaceAll("\\", "/")), preservedInstructions: [] };
        }
        const plan = await buildInstallPlan({ project: target.root, scm: target.scm });
        const signature = await fingerprint(plan);
        if (started !== generation) throw new Error(t("La revisión del plan fue cancelada"));
        pending = { operation, signature, options: { project: target.root, scm: target.scm } };
        return { operation, root: plan.root, projectName: plan.projectName, scm: plan.scm,
          actions: plan.actions.map(({ relativePath, action, expected_sha256 }) => ({ path: relativePath,
            action: action === "replace" && expected_sha256 === null ? "create" : action })),
          integrationFiles: (await agentIntegrationFiles(plan.root)).map((path) => relative(plan.root, path).replaceAll("\\", "/")),
          preservedInstructions: plan.replacedInstructions.map(({ relativePath }) => relativePath) };
      } finally { busy = false; }
    },
    cancel() { generation++; pending = null; },
    async confirm() {
      if (busy) throw new Error(t("Hay una preparación en curso"));
      if (!pending) throw new Error(t("Primero revisa un plan de instalación"));
      const selected = pending;
      pending = null;
      busy = true;
      try {
        if (selected.operation === "upgrade") {
          if (await upgradeSnapshot(selected.plan) !== selected.signature) throw new Error(t("El proyecto cambió; vuelve a revisar el plan"));
          return { ...await applyUpgradePlan(selected.plan, { env }), operation: "upgrade" };
        }
        const target = await resolveInstallTarget(selected.options.project, selected.options.scm);
        const current = await buildInstallPlan({ project: target.root, scm: target.scm });
        if (await fingerprint(current) !== selected.signature) throw new Error(t("El proyecto cambió; vuelve a revisar el plan"));
        return await apply(current);
      } finally { busy = false; }
    },
  };
}
