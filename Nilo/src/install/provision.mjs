import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { configureDockerQualityRunner, repairDockerQualityRunner } from "#execution/execution";
import { readHarnessConfig } from "#install/install";
import { ownerHome } from "#governance/owner-profile";
import { isClosed, requiresAudit } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";
import { addQuestions, pendingQuestions, readHumanGate } from "#work/human-gate";
import { ISOLATION_MODES, assertDockerIsolation, projectIsolation } from "#execution/isolation";

/**
 * Provisión autónoma de lo que el arnés necesita (T1, 8.0.0).
 *
 * Desde 9.0.0 (H1) sólo se aprovisiona con `execution.isolation: docker`: las
 * pruebas corren en el host por defecto, y Docker es el perfil que el
 * propietario activa con `nilo isolation docker --apply`.
 *
 * Hasta 7.1.2, sin Docker Nilo no tenía runner y lo convertía en una decisión
 * del propietario: configurar una imagen que él había construido o firmar cada
 * candidato con su passphrase. El propietario decidió (2026-10-02) que Nilo sabe
 * qué herramientas necesita y se las instala él mismo, cuando llega su uso, como
 * hacen los arneses que instalan sus dependencias. Docker es obligatorio para
 * auditar: si falta, Nilo lo instala y arranca sin interacción.
 *
 * Lo único que no puede hacer solo es lo que el sistema operativo reserva a un
 * humano: aceptar la ventana de elevación (UAC), escribir la contraseña de
 * `sudo` o reiniciar. Eso no se fuerza ni se rodea: queda PENDING con su causa,
 * y el Human-Gate de la initiative pregunta al propietario si instalar ahora,
 * sin parar el trabajo que no necesita el runner.
 *
 * Docker es de la máquina, no del proyecto: el registro vive en
 * `~/.nilo/runtime/provisioning/` (o `NILO_HOME`).
 */

export const PROVISION_SCHEMA_VERSION = "1.0.0";
export const DOCKER_DESKTOP_EXE = "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe";
/** Cuánto se espera a que el daemon responda tras arrancarlo. */
export const DAEMON_WAIT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 30 * 60_000;

export function provisioningPath(tool = "docker") {
  return join(ownerHome(), "runtime", "provisioning", `${tool}.json`);
}

/** Ejecuta sin shell y con límite de tiempo. Nunca lanza: un fallo es un resultado. */
export function runCommand(executable, args = [], { cwd, timeoutMs = 60_000, detached = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, shell: false, windowsHide: true, detached, stdio: detached ? "ignore" : "pipe" });
    } catch (error) {
      resolve({ exit_code: -1, stdout: "", stderr: error.message, missing: true });
      return;
    }
    if (detached) { child.on("error", (error) => resolve({ exit_code: -1, stdout: "", stderr: error.message, missing: error.code === "ENOENT" })); child.unref(); setTimeout(() => resolve({ exit_code: 0, stdout: "", stderr: "", detached: true }), 500); return; }
    let stdout = ""; let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-65_536); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-65_536); });
    const timer = setTimeout(() => { child.kill(); resolve({ exit_code: -1, stdout, stderr: `${stderr}\ntimeout tras ${timeoutMs} ms`, timed_out: true }); }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => { clearTimeout(timer); resolve({ exit_code: -1, stdout, stderr: error.message, missing: error.code === "ENOENT" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ exit_code: code ?? -1, stdout, stderr }); });
  });
}

/**
 * Cómo se instala y arranca Docker en cada plataforma, sin interacción.
 *
 * - Windows: Docker Desktop por `winget`, con la licencia aceptada en la propia
 *   instalación para que el primer arranque no abra un diálogo. Necesita WSL2.
 * - macOS: `colima` y el cliente `docker` por Homebrew: sin aplicación gráfica,
 *   sin licencia y sin `sudo`.
 * - Linux: el script oficial de Docker y `systemctl`, con `sudo -n` (sin
 *   contraseña) o como root.
 */
export function dockerPlan(platform = process.platform) {
  if (platform === "win32") {
    return {
      elevation: { probe: ["net", ["session"]], cause: "instalar WSL2 y Docker Desktop exige permisos de administrador (ventana UAC)" },
      prerequisites: [{ id: "wsl", check: ["wsl", ["--status"]], install: ["wsl", ["--install", "--no-distribution"]], reboot: true }],
      install: [{ id: "docker-desktop", command: ["winget", ["install", "--id", "Docker.DockerDesktop", "-e", "--silent",
        "--accept-package-agreements", "--accept-source-agreements", "--override", "install --quiet --accept-license"]] }],
      start: { command: [DOCKER_DESKTOP_EXE, []], detached: true },
    };
  }
  if (platform === "darwin") {
    return {
      elevation: null,
      prerequisites: [{ id: "homebrew", check: ["brew", ["--version"]], install: null,
        cause: "Homebrew no está instalado: su instalación pide la contraseña del sistema" }],
      install: [{ id: "colima", command: ["brew", ["install", "colima", "docker"]] }],
      start: { command: ["colima", ["start"]], detached: false },
    };
  }
  return {
    elevation: { probe: ["sudo", ["-n", "true"]], root: true, cause: "instalar Docker Engine exige root o sudo sin contraseña" },
    prerequisites: [],
    install: [{ id: "docker-engine", command: ["sh", ["-c", "curl -fsSL https://get.docker.com | sudo -n sh && sudo -n usermod -aG docker \"$(id -un)\""]] }],
    start: { command: ["sudo", ["-n", "systemctl", "start", "docker"]], detached: false },
  };
}

/** ¿Está el cliente? ¿Responde el daemon? */
export async function dockerState({ run = runCommand } = {}) {
  const client = await run("docker", ["--version"], { timeoutMs: 20_000 });
  if (client.exit_code !== 0) return { cli: false, daemon: false };
  const info = await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 30_000 });
  const server = info.exit_code === 0 ? info.stdout.trim() : "";
  return { cli: true, daemon: Boolean(server), client_version: client.stdout.trim(), server_version: server || null,
    ...(server ? {} : { daemon_error: (info.stderr ?? "").trim().slice(-300) }) };
}

export async function readProvisioning(tool = "docker") {
  const path = provisioningPath(tool);
  return (await exists(path)) ? readJson(path).catch(() => null) : null;
}

async function record(entry) {
  const value = { schema_version: PROVISION_SCHEMA_VERSION, tool: "docker", ...entry, checked_at: new Date().toISOString() };
  await writeJsonAtomic(provisioningPath("docker"), value);
  return value;
}

const commandText = ([executable, args]) => [executable, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");

async function elevated(plan, { run, uid }) {
  if (!plan.elevation) return true;
  if (plan.elevation.root && uid === 0) return true;
  return (await run(...plan.elevation.probe, { timeoutMs: 20_000 })).exit_code === 0;
}

async function waitForDaemon({ run, sleep, waitMs }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = await dockerState({ run });
    if (state.daemon || Date.now() >= deadline) return state;
    await sleep(3_000);
  }
}

/**
 * Deja Docker instalado y su daemon respondiendo, o dice exactamente qué falta.
 *
 * `allowElevation` es la respuesta del propietario en el Human-Gate ("Instalar
 * ahora"): sólo entonces se lanza lo que abrirá la ventana de elevación del
 * sistema, que él acepta. Sin ella, lo que la exige queda PENDING sin intentarse:
 * un intento a ciegas dejaría la ventana esperando a nadie.
 */
export async function ensureDocker({ platform = process.platform, allowElevation = false, run = runCommand,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), waitMs = DAEMON_WAIT_MS, uid = process.getuid?.() } = {}) {
  const plan = dockerPlan(platform);
  const steps = [];
  const step = async (id, command, options = {}) => {
    const result = await run(command[0], command[1], { timeoutMs: INSTALL_TIMEOUT_MS, ...options });
    steps.push({ id, command: commandText(command), exit_code: result.exit_code, ...(result.timed_out ? { timed_out: true } : {}),
      ...(result.exit_code === 0 ? {} : { stderr: (result.stderr ?? "").trim().slice(-500) }) });
    return result;
  };
  let state = await dockerState({ run });
  if (state.daemon) return record({ status: "READY", platform, client_version: state.client_version, server_version: state.server_version, steps });

  if (!state.cli) {
    if (!(await elevated(plan, { run, uid })) && !allowElevation) {
      return record({ status: "PENDING", needs: "elevation", platform, reason: plan.elevation.cause, steps });
    }
    for (const prerequisite of plan.prerequisites) {
      if ((await run(...prerequisite.check, { timeoutMs: 30_000 })).exit_code === 0) continue;
      if (!prerequisite.install) return record({ status: "PENDING", needs: "elevation", platform, reason: prerequisite.cause, steps });
      const installed = await step(prerequisite.id, prerequisite.install);
      if (installed.exit_code !== 0) return record({ status: "FAILED", platform, reason: `no se pudo instalar ${prerequisite.id}`, steps });
      if (prerequisite.reboot && (await run(...prerequisite.check, { timeoutMs: 30_000 })).exit_code !== 0) {
        return record({ status: "PENDING", needs: "reboot", platform, reason: `${prerequisite.id} quedó instalado y necesita reiniciar el equipo`, steps });
      }
    }
    for (const install of plan.install) {
      const installed = await step(install.id, install.command);
      if (installed.exit_code !== 0) {
        return record({ status: installed.timed_out ? "PENDING" : "FAILED", ...(installed.timed_out ? { needs: "elevation" } : {}), platform,
          reason: `no se pudo instalar ${install.id}${installed.timed_out ? ": nadie aceptó la ventana de elevación a tiempo" : ""}`, steps });
      }
    }
    state = await dockerState({ run });
    if (!state.cli) return record({ status: "PENDING", needs: "reboot", platform, reason: "Docker quedó instalado pero su cliente no responde hasta reiniciar la sesión o el equipo", steps });
  }

  await step("start", plan.start.command, { detached: plan.start.detached, timeoutMs: 120_000 });
  state = await waitForDaemon({ run, sleep, waitMs });
  if (state.daemon) return record({ status: "READY", platform, client_version: state.client_version, server_version: state.server_version, steps });
  return record({ status: "FAILED", platform, reason: `el daemon de Docker no respondió tras arrancarlo: ${state.daemon_error ?? "sin respuesta"}`, steps });
}

/** La pregunta con que Nilo pide al propietario lo que el sistema le reserva. */
export const DOCKER_GATE_KEY = "provision:docker";
export const INSTALL_NOW = "Instalar ahora";
export const LATER = "Más tarde";

function ownerQuestion(record, units) {
  const reboot = record.needs === "reboot";
  return { key: DOCKER_GATE_KEY, kind: "decision", header: "Docker",
    question: reboot ? "Docker necesita reiniciar el equipo para terminar de instalarse: ¿reinicias y sigo con la instalación?"
      : "Nilo necesita Docker para auditar y su instalación pide permisos del sistema: ¿lo instalo ahora?",
    options: [{ label: INSTALL_NOW, description: reboot ? "Reinicia el equipo; al volver, Nilo termina la instalación solo"
      : `${record.reason}. Se abrirá la ventana del sistema: acéptala` },
    { label: LATER, description: "Las units que se auditan esperan; el resto del trabajo sigue" }],
    recommended: INSTALL_NOW, affects: units, needed_before: "certify" };
}

/** Las units abiertas que se auditan, por initiative: lo que retiene la falta del runner. */
async function certifyingUnits(root) {
  const byInitiative = new Map();
  for (const entry of (await unitLocations(root)).values()) {
    if (isClosed(entry.item.status) || !requiresAudit(entry.item)) continue;
    byInitiative.set(entry.initiative_id, [...(byInitiative.get(entry.initiative_id) ?? []), entry.item.id]);
  }
  return byInitiative;
}

async function dockerQuestions(root) {
  const questions = [];
  for (const initiative of (await certifyingUnits(root)).keys()) {
    for (const question of (await readHumanGate(root, initiative)).questions) {
      if (question.key === DOCKER_GATE_KEY) questions.push({ initiative, question });
    }
  }
  return questions;
}

/** ¿Respondió el propietario "Instalar ahora" después del último intento registrado? */
async function ownerAuthorizedInstall(root, previous) {
  const since = Date.parse(previous?.checked_at ?? 0);
  return (await dockerQuestions(root)).some(({ question }) => question.answer?.choice === INSTALL_NOW
    && Date.parse(question.answer.answered_at) >= since);
}

/** Añade la pregunta a cada initiative con units que se auditan, si no la tiene ya pendiente. */
async function askOwner(root, record) {
  const asked = [];
  for (const [initiative, units] of await certifyingUnits(root)) {
    const pending = pendingQuestions(await readHumanGate(root, initiative)).some((question) => question.key === DOCKER_GATE_KEY);
    if (pending) continue;
    await addQuestions(root, initiative, [ownerQuestion(record, units)], { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
    asked.push(initiative);
  }
  return asked;
}

/**
 * `nilo tools:ensure TOOL --apply`: deja la herramienta lista o dice qué falta.
 * Sin `--apply` sólo dice el estado. Lo que el sistema reserva al propietario
 * entra en el Human-Gate de las initiatives que lo necesitan y retiene sólo la
 * certificación de sus units.
 */
export async function ensureTools({ project = ".", tools = ["docker"], apply = false, deps = {} } = {}) {
  const root = await resolveProject(project);
  const unknown = tools.filter((tool) => !["docker", "runner"].includes(tool));
  if (unknown.length) throw new Error(`TOOLS-UNKNOWN: Nilo no sabe aprovisionar ${unknown.join(", ")}; conoce docker y runner`);
  assertDockerIsolation(await (deps.readConfig ?? readHarnessConfig)(root), `tools:ensure ${tools.join(" ")}`);
  const result = {};
  if (!apply) {
    result.docker = { status: "preview", state: await dockerState({ run: deps.run }), provisioning: await readProvisioning("docker") };
    if (tools.includes("runner")) result.runner = { status: "preview", toolchain: await projectToolchain(root) };
    return { status: "preview", tools: result };
  }
  // El runner necesita Docker: se asegura primero, siempre.
  const previous = await readProvisioning("docker");
  const record = await ensureDocker({ ...deps, allowElevation: deps.allowElevation ?? await ownerAuthorizedInstall(root, previous) });
  result.docker = record.status === "PENDING" ? { ...record, human_gate: await askOwner(root, record) } : record;
  if (tools.includes("runner")) {
    result.runner = record.status !== "READY"
      ? { status: "PENDING", reason: `el runner necesita Docker, que está ${record.status}: ${record.reason ?? "sin daemon"}` }
      : await ensureRunner(root, { run: deps.run ?? runCommand, configure: deps.configure ?? configureDockerQualityRunner,
        readConfig: deps.readConfig ?? readHarnessConfig, writeConfig: deps.writeConfig ?? ((target, value) => writeManagedJson(harnessPaths(target).config, value)) });
  }
  return { status: Object.values(result).every((entry) => ["READY", "preview"].includes(entry.status)) ? (apply ? "ready" : "preview") : "pending", tools: result };
}

/**
 * `nilo isolation [host|docker] [--apply]`: dónde corren las pruebas del
 * proyecto, la decisión del propietario (H1, 9.0.0). Sin modo, dice el actual.
 * `docker` escribe el modo y después aprovisiona: lo que el sistema reserve al
 * propietario va al Human-Gate. `host` conserva la configuración del runner
 * para volver a ella.
 */
export async function setIsolation({ project = ".", mode, apply = false, deps = {} } = {}) {
  const root = await resolveProject(project);
  const readConfig = deps.readConfig ?? readHarnessConfig;
  const writeConfig = deps.writeConfig ?? ((target, value) => writeManagedJson(harnessPaths(target).config, value));
  const config = await readConfig(root);
  const current = projectIsolation(config);
  const runner = { image: config?.execution?.runners?.docker?.image ?? null };
  if (mode === undefined) return { status: "current", isolation: current, runner };
  if (!ISOLATION_MODES.includes(mode)) throw new Error(`ISOLATION-MODE-UNKNOWN: ${mode}; los modos son ${ISOLATION_MODES.join(" y ")}`);
  if (!apply) return { status: "preview", isolation: current, target: mode, runner };
  if (current !== mode) await writeConfig(root, { ...config, execution: { ...config.execution, isolation: mode } });
  if (mode === "host") return { status: "applied", isolation: "host", runner };
  const provisioning = await (deps.ensureTools ?? ensureTools)({ project: root, tools: ["runner"], apply: true, deps });
  return { status: "applied", isolation: "docker", provisioning };
}

/** `nilo tools:status`: qué hay en esta máquina y qué registró la última provisión. */
export async function toolsStatus({ deps = {} } = {}) {
  return { docker: { state: await dockerState({ run: deps.run }), provisioning: await readProvisioning("docker") } };
}

/**
 * La toolchain del proyecto, leída de sus propios ficheros (T2). Es lo que
 * decide la imagen del runner: el propietario ya no la construye a mano, y el
 * desfase de Node entre host y runner (#78) deja de existir porque la imagen se
 * hace con la versión que el proyecto declara.
 */
export async function projectToolchain(root, { hostNode = process.versions.node } = {}) {
  const read = (name) => readFile(join(root, name), "utf8").then((text) => text.trim()).catch(() => null);
  const pkg = await read("package.json").then((text) => (text ? JSON.parse(text) : null)).catch(() => null);
  const hostMajor = Number(String(hostNode).split(".")[0]);
  const major = (spec) => { const found = String(spec ?? "").match(/(\d+)/); return found ? Number(found[1]) : null; };
  let node = null;
  if (pkg || await read(".nvmrc") || await read(".node-version")) {
    const pinned = major(await read(".nvmrc")) ?? major(await read(".node-version"));
    const engines = pkg?.engines?.node;
    const minimum = /^\s*>=?\s*v?\d/.test(engines ?? "") ? major(engines) : null;
    node = { major: pinned ?? (minimum !== null ? Math.max(hostMajor, minimum) : major(engines) ?? hostMajor),
      source: pinned !== null ? "version-file" : engines ? "engines" : "host" };
  }
  const packageManager = typeof pkg?.packageManager === "string" && /^[a-z]+@\d[\w.+-]*$/i.test(pkg.packageManager) ? pkg.packageManager : null;
  const python = Boolean(await read("pyproject.toml") || await read("requirements.txt") || await read("setup.py"));
  const pythonVersion = (await read(".python-version"))?.match(/^(\d+\.\d+)/)?.[1] ?? null;
  return { node, package_manager: packageManager, python: python ? { version: pythonVersion ?? "3.12" } : null };
}

/** El Dockerfile del runner para esa toolchain: usuario no root lo pone el runner, la red la corta el runner. */
export function runnerDockerfile(toolchain) {
  if (!toolchain.node && !toolchain.python) {
    throw new Error("TOOLCHAIN-UNKNOWN: Nilo no reconoce la toolchain del proyecto (ni package.json, ni .nvmrc, ni pyproject.toml/requirements.txt); "
      + "el planner decide la imagen y se registra con nilo quality:runner:configure --image REFERENCIA --apply");
  }
  const base = toolchain.node ? `node:${toolchain.node.major}-bookworm-slim` : `python:${toolchain.python.version}-slim`;
  const packages = ["git", "ca-certificates", ...(toolchain.node && toolchain.python ? ["python3", "python3-pip", "python3-venv"] : [])];
  return [
    "# Generado por Nilo (tools:ensure runner) desde la toolchain del proyecto. No editar: se rehace cuando cambia.",
    `FROM ${base}`,
    `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    // El runner corre con un usuario sin home y el rootfs de sólo lectura: lo escribible es /tmp.
    "ENV HOME=/tmp NPM_CONFIG_CACHE=/tmp/.npm COREPACK_HOME=/opt/corepack",
    ...(toolchain.package_manager ? [`RUN corepack enable && corepack prepare ${toolchain.package_manager} --activate && chmod -R a+rX /opt/corepack`] : []),
    "WORKDIR /workspace",
    "",
  ].join("\n");
}

const projectSlug = (root) => basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "proyecto";

/**
 * Deja el runner del proyecto listo: Docker en marcha, la imagen construida
 * desde la toolchain y registrada por la vía de siempre (que fija la referencia
 * inmutable y verifica el aislamiento). Una imagen que sigue existiendo con la
 * misma huella no se rehace; una huella distinta (otra versión de Node, otro
 * gestor) o una imagen borrada, sí. Sustituye a `quality:runner:repair`.
 */
/**
 * Las imágenes por ámbito (#54) las registra el planner, no Nilo: si una
 * pineada desapareció del host se vuelve a descargar la misma referencia
 * (lo que hacía `quality:runner:repair`); una que no se puede descargar se dice.
 */
async function restoreScoped(root, docker, { invoke, repair }) {
  const scoped = docker?.scoped_images ?? [];
  if (!scoped.length) return {};
  const results = [];
  for (const entry of scoped) {
    try { results.push({ path: entry.path, ...(await repair({ project: root, paths: [entry.path], apply: true, invoke })) }); }
    catch (error) { results.push({ path: entry.path, status: "FAILED", reason: error.message }); }
  }
  return { scoped: results };
}

export async function ensureRunner(root, { run = runCommand, invoke = run, configure, readConfig, writeConfig, repair = repairDockerQualityRunner } = {}) {
  const toolchain = await projectToolchain(root);
  const dockerfile = runnerDockerfile(toolchain);
  const fingerprint = sha256(dockerfile).slice(0, 12);
  const tag = `nilo-runner-${projectSlug(root)}:${fingerprint}`;
  const config = await readConfig(root);
  const current = config?.execution?.runners?.docker;
  const imagePresent = current?.image ? (await run("docker", ["image", "inspect", "--format", "{{.Id}}", current.image], { timeoutMs: 30_000 })).exit_code === 0 : false;
  if (current?.provisioned?.fingerprint === fingerprint && imagePresent) {
    return { status: "READY", image: current.image, fingerprint, rebuilt: false, toolchain, ...await restoreScoped(root, current, { invoke, repair }) };
  }
  const directory = join(root, ".Nilo", "runtime", "runner");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "Dockerfile"), dockerfile, "utf8");
  const built = await run("docker", ["build", "-t", tag, "-f", join(directory, "Dockerfile"), directory], { cwd: root, timeoutMs: 30 * 60_000 });
  if (built.exit_code !== 0) {
    return { status: "FAILED", fingerprint, toolchain, reason: `docker build terminó con ${built.exit_code}: ${(built.stderr ?? "").trim().slice(-800)}` };
  }
  const configured = await configure({ project: root, image: tag, apply: true, invoke });
  const next = await readConfig(root);
  next.execution.runners.docker.provisioned = { fingerprint, tag, dockerfile: ".Nilo/runtime/runner/Dockerfile", toolchain, built_at: new Date().toISOString() };
  await writeConfig(root, next);
  return { status: "READY", image: configured.runner.image, fingerprint, rebuilt: true, toolchain,
    ...(configured.warnings ? { warnings: configured.warnings } : {}), ...await restoreScoped(root, next.execution.runners.docker, { invoke, repair }) };
}
