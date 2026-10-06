import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DOCKER_DESKTOP_EXE, DOCKER_GATE_KEY, INSTALL_NOW, dockerPlan, ensureDocker, ensureRunner, ensureTools, projectToolchain, provisioningPath, readProvisioning, runnerDockerfile } from "#install/provision";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { answerQuestions, readHumanGate } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Una máquina simulada: qué comandos existen, qué devuelven y cómo cambia el
 * estado al instalar o arrancar. Ninguna prueba instala Docker de verdad.
 */
function machine({ cli = false, daemon = false, elevated = true, wsl = true, brew = true, install = 0, installTimesOut = false,
  startsDaemon = true, installsCli = true } = {}) {
  const state = { cli, daemon, wsl, calls: [] };
  const ok = (stdout = "") => ({ exit_code: 0, stdout, stderr: "" });
  const fail = (stderr = "falló") => ({ exit_code: 1, stdout: "", stderr });
  const missing = () => ({ exit_code: -1, stdout: "", stderr: "spawn ENOENT", missing: true });
  const run = async (executable, args = []) => {
    const line = [executable, ...args].join(" ");
    state.calls.push(line);
    if (executable === "docker" && args[0] === "--version") return state.cli ? ok("Docker version 27.1.1") : missing();
    if (executable === "docker" && args[0] === "info") return state.daemon ? ok("27.1.1") : fail("Cannot connect to the Docker daemon");
    if (line === "net session" || line === "sudo -n true") return elevated ? ok() : fail("Acceso denegado");
    if (line === "wsl --status") return state.wsl ? ok() : fail("WSL no está instalado");
    if (line.startsWith("wsl --install")) { return ok(); }
    if (line === "brew --version") return brew ? ok("Homebrew 4.3") : missing();
    if (executable === "winget" || executable === "brew" || executable === "sh") {
      if (installTimesOut) return { exit_code: -1, stdout: "", stderr: "timeout", timed_out: true };
      if (install !== 0) return fail("instalación fallida");
      if (installsCli) state.cli = true;
      return ok();
    }
    if (executable === DOCKER_DESKTOP_EXE || line === "colima start" || line === "sudo -n systemctl start docker") {
      if (startsDaemon) state.daemon = true;
      return ok();
    }
    return missing();
  };
  return { run, state };
}

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-provision-"));
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = directory;
  t.after(async () => { process.env.NILO_HOME = previous; if (previous === undefined) delete process.env.NILO_HOME; await rm(directory, { recursive: true, force: true }); });
  return directory;
}

const options = (platform, fake, extra = {}) => ({ platform, run: fake.run, sleep: async () => {}, waitMs: 0, uid: 1000, ...extra });

test("un Docker que ya responde no instala ni arranca nada y queda READY", async (t) => {
  await home(t);
  const fake = machine({ cli: true, daemon: true });
  const result = await ensureDocker(options("win32", fake));
  assert.equal(result.status, "READY");
  assert.deepEqual(result.steps, []);
  assert.ok(fake.state.calls.every((call) => call.startsWith("docker ")), fake.state.calls.join("\n"));
  assert.deepEqual(await readProvisioning(), result, "la provisión queda registrada en el home de Nilo");
  assert.equal(provisioningPath(), join(process.env.NILO_HOME, "runtime", "provisioning", "docker.json"));
});

test("con el cliente instalado y el daemon parado, Nilo lo arranca y espera a que responda", async (t) => {
  await home(t);
  for (const platform of ["win32", "darwin", "linux"]) {
    const fake = machine({ cli: true, daemon: false });
    const result = await ensureDocker(options(platform, fake));
    assert.equal(result.status, "READY", platform);
    assert.deepEqual(result.steps.map((step) => step.id), ["start"], platform);
    assert.ok(!fake.state.calls.some((call) => /winget|brew install|get\.docker\.com/.test(call)), `${platform} no reinstala`);
  }
});

test("sin Docker y con privilegios, Nilo lo instala sin interacción en cada plataforma", async (t) => {
  await home(t);
  const esperado = { win32: /^winget install --id Docker\.DockerDesktop -e --silent .*--accept-package-agreements .*install --quiet --accept-license/,
    darwin: /^brew install colima docker$/, linux: /^sh -c curl -fsSL https:\/\/get\.docker\.com \| sudo -n sh/ };
  for (const [platform, pattern] of Object.entries(esperado)) {
    const fake = machine();
    const result = await ensureDocker(options(platform, fake));
    assert.equal(result.status, "READY", `${platform}: ${JSON.stringify(result)}`);
    assert.ok(fake.state.calls.some((call) => pattern.test(call)), `${platform}: ${fake.state.calls.join(" | ")}`);
  }
});

test("lo que exige elevación queda PENDING sin intentarse hasta que el propietario lo autoriza", async (t) => {
  await home(t);
  const sinPermiso = machine({ elevated: false });
  const pending = await ensureDocker(options("win32", sinPermiso));
  assert.deepEqual([pending.status, pending.needs], ["PENDING", "elevation"]);
  assert.match(pending.reason, /administrador/);
  assert.ok(!sinPermiso.state.calls.some((call) => call.startsWith("winget")), "no abre una ventana de elevación que nadie aceptará");

  // Con la respuesta del Human-Gate ("Instalar ahora") se intenta: la ventana la acepta el propietario.
  const autorizado = machine({ elevated: false });
  assert.equal((await ensureDocker(options("win32", autorizado, { allowElevation: true }))).status, "READY");
  assert.ok(autorizado.state.calls.some((call) => call.startsWith("winget install")));

  // Si nadie acepta la ventana a tiempo, sigue pendiente de elevación, no fallida.
  const sinRespuesta = await ensureDocker(options("win32", machine({ elevated: false, installTimesOut: true }), { allowElevation: true }));
  assert.deepEqual([sinRespuesta.status, sinRespuesta.needs], ["PENDING", "elevation"]);
});

test("WSL recién instalado en Windows deja la provisión pendiente de reinicio", async (t) => {
  await home(t);
  const fake = machine({ wsl: false });
  const result = await ensureDocker(options("win32", fake));
  assert.deepEqual([result.status, result.needs], ["PENDING", "reboot"]);
  assert.deepEqual(result.steps.map((step) => step.id), ["wsl"]);
});

test("sin Homebrew en macOS queda pendiente: su instalación pide la contraseña", async (t) => {
  await home(t);
  const result = await ensureDocker(options("darwin", machine({ brew: false })));
  assert.deepEqual([result.status, result.needs], ["PENDING", "elevation"]);
  assert.match(result.reason, /Homebrew/);
});

test("un daemon que no responde tras arrancar es un fallo con su causa, no un éxito", async (t) => {
  await home(t);
  const result = await ensureDocker(options("linux", machine({ cli: true, startsDaemon: false })));
  assert.equal(result.status, "FAILED");
  assert.match(result.reason, /daemon de Docker no respondió/);
  const plan = dockerPlan("linux");
  assert.deepEqual(plan.start.command, ["sudo", ["-n", "systemctl", "start", "docker"]]);
  assert.match(await readFile(provisioningPath(), "utf8"), /"status": "FAILED"/);
});

// T2: Nilo hace la imagen del runner con la toolchain que el proyecto declara.
async function proyecto(t, files) {
  const root = await mkdtemp(join(tmpdir(), "nilo-toolchain-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), typeof content === "string" ? content : JSON.stringify(content), "utf8");
  return root;
}

test("la toolchain sale de los ficheros del proyecto: versión fijada, engines o la del host", async (t) => {
  const host = { hostNode: "24.3.0" };
  assert.deepEqual((await projectToolchain(await proyecto(t, { "package.json": {}, ".nvmrc": "v20.11.1" }), host)).node, { major: 20, source: "version-file" });
  assert.deepEqual((await projectToolchain(await proyecto(t, { "package.json": { engines: { node: ">=18" } } }), host)).node, { major: 24, source: "engines" },
    "un mínimo que el host cumple usa la del host: es la que el developer prueba");
  assert.deepEqual((await projectToolchain(await proyecto(t, { "package.json": { engines: { node: "^22.4.0" } } }), host)).node, { major: 22, source: "engines" });
  assert.deepEqual((await projectToolchain(await proyecto(t, { "package.json": {} }), host)).node, { major: 24, source: "host" });
  const pnpm = await projectToolchain(await proyecto(t, { "package.json": { packageManager: "pnpm@9.1.0" } }), host);
  assert.equal(pnpm.package_manager, "pnpm@9.1.0");
  const python = await projectToolchain(await proyecto(t, { "pyproject.toml": "[project]\n", ".python-version": "3.11.4\n" }), host);
  assert.deepEqual([python.node, python.python], [null, { version: "3.11" }]);
});

test("el Dockerfile sigue a la toolchain y una sin reconocer no se adivina", async () => {
  const node = runnerDockerfile({ node: { major: 20 }, package_manager: "pnpm@9.1.0", python: null });
  assert.match(node, /^FROM node:20-bookworm-slim$/m);
  assert.match(node, /corepack prepare pnpm@9\.1\.0 --activate/);
  assert.match(node, /ENV HOME=\/tmp/);
  assert.match(runnerDockerfile({ node: null, package_manager: null, python: { version: "3.11" } }), /^FROM python:3\.11-slim$/m);
  assert.match(runnerDockerfile({ node: { major: 22 }, package_manager: null, python: { version: "3.12" } }), /install -y --no-install-recommends git ca-certificates python3 python3-pip python3-venv/);
  assert.throws(() => runnerDockerfile({ node: null, package_manager: null, python: null }), /TOOLCHAIN-UNKNOWN/);
});

test("ensureRunner construye y registra la imagen una vez, y la rehace si cambia la toolchain o desaparece", async (t) => {
  const root = await proyecto(t, { "package.json": { engines: { node: "^20.0.0" } } });
  let config = { execution: { runners: {} } };
  const builds = []; let present = true;
  const run = async (executable, args) => {
    if (args[0] === "build") { builds.push(args[2]); return { exit_code: 0, stdout: "", stderr: "" }; }
    if (args[0] === "image" && args[1] === "inspect") return present ? { exit_code: 0, stdout: "sha256:x" } : { exit_code: 1, stdout: "", stderr: "No such image" };
    return { exit_code: 0, stdout: "", stderr: "" };
  };
  const configure = async ({ image }) => {
    config = { execution: { isolation: "docker", runners: { docker: { image: `${image.split(":")[0]}@sha256:${"a".repeat(64)}` } } } };
    return { runner: { image: config.execution.runners.docker.image } };
  };
  const deps = { run, configure, readConfig: async () => structuredClone(config), writeConfig: async (_root, value) => { config = value; } };

  const first = await ensureRunner(root, deps);
  assert.deepEqual([first.status, first.rebuilt], ["READY", true]);
  assert.match(builds[0], /^nilo-runner-[a-z0-9-]+:[a-f0-9]{12}$/);
  assert.match(await readFile(join(root, ".Nilo", "runtime", "runner", "Dockerfile"), "utf8"), /FROM node:20-bookworm-slim/);
  assert.equal(config.execution.runners.docker.provisioned.fingerprint, first.fingerprint);

  assert.equal((await ensureRunner(root, deps)).rebuilt, false, "misma huella e imagen presente: no se rehace");
  present = false;
  assert.equal((await ensureRunner(root, deps)).rebuilt, true, "una imagen borrada se rehace sin intervención");
  present = true;
  await writeFile(join(root, "package.json"), JSON.stringify({ engines: { node: "^22.0.0" } }), "utf8");
  const changed = await ensureRunner(root, deps);
  assert.equal(changed.rebuilt, true, "otra versión de Node cambia la huella y reconstruye");
  assert.notEqual(changed.fingerprint, first.fingerprint);
  assert.equal(builds.length, 3);
});

// T1 en el proyecto: lo que el sistema reserva al propietario entra en el
// Human-Gate de las initiatives que certifican, y su respuesta lo desbloquea.
async function proyectoNilo(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tools-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tools" }));
  // Aprovisionar es del perfil Docker (H1, 9.0.0): lo activa el propietario.
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.isolation = "docker";
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ALTA", goal: "Unit de riesgo alto que se certifica", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  return root;
}

test("tools:ensure sin permisos pregunta en el gate, retiene sólo la certificación y, con Instalar ahora, instala", async (t) => {
  await home(t);
  const root = await proyectoNilo(t);
  const sinPermiso = machine({ elevated: false });
  const pending = await ensureTools({ project: root, tools: ["docker"], apply: true, deps: options("win32", sinPermiso) });
  assert.equal(pending.status, "pending");
  assert.deepEqual(pending.tools.docker.human_gate, ["fixture"]);
  const gate = await readHumanGate(root, "fixture");
  const [question] = gate.questions;
  assert.deepEqual([question.key, question.needed_before, question.affects, question.recommended],
    [DOCKER_GATE_KEY, "certify", ["UNIT-ALTA"], INSTALL_NOW]);
  // Repetir no la duplica mientras siga pendiente.
  await ensureTools({ project: root, tools: ["docker"], apply: true, deps: options("win32", machine({ elevated: false })) });
  assert.equal((await readHumanGate(root, "fixture")).questions.length, 1);

  // El propietario responde "Instalar ahora": el siguiente intento abre la ventana del sistema y la acepta él.
  await answerQuestions(root, "fixture", [{ question_id: question.id, choice: INSTALL_NOW }], { via: "ask" });
  const autorizado = machine({ elevated: false });
  const ready = await ensureTools({ project: root, tools: ["docker"], apply: true, deps: options("win32", autorizado) });
  assert.equal(ready.status, "ready");
  assert.ok(autorizado.state.calls.some((call) => call.startsWith("winget install")));
});

test("tools:ensure sin --apply sólo dice el estado, y una herramienta desconocida falla", async (t) => {
  await home(t);
  const root = await proyectoNilo(t);
  const fake = machine({ cli: true, daemon: true });
  const preview = await ensureTools({ project: root, tools: ["docker"], deps: { run: fake.run } });
  assert.equal(preview.status, "preview");
  assert.equal(preview.tools.docker.state.daemon, true);
  assert.ok(!fake.state.calls.some((call) => /winget|start/.test(call)));
  await assert.rejects(ensureTools({ project: root, tools: ["kubectl"], apply: true }), /TOOLS-UNKNOWN/);
});

// T2 conectado: `tools:ensure runner` deja Docker listo y el runner del proyecto registrado.
test("tools:ensure runner asegura Docker y construye y registra la imagen del proyecto", async (t) => {
  await home(t);
  const root = await proyectoNilo(t);
  await writeFile(join(root, "package.json"), JSON.stringify({ engines: { node: "^22.0.0" } }), "utf8");
  const fake = machine({ cli: true, daemon: true });
  const builds = [];
  const run = async (executable, args = [], options) => {
    if (executable === "docker" && args[0] === "build") { builds.push(args[2]); return { exit_code: 0, stdout: "", stderr: "" }; }
    if (executable === "docker" && args[0] === "image") return { exit_code: 1, stdout: "", stderr: "No such image" };
    return fake.run(executable, args, options);
  };
  let config = { execution: { isolation: "docker", runners: {} } };
  const deps = { ...options("linux", { run }), configure: async ({ image }) => {
    config = { execution: { isolation: "docker", runners: { docker: { image: `${image.split(":")[0]}@sha256:${"b".repeat(64)}` } } } };
    return { runner: { image: config.execution.runners.docker.image } };
  }, readConfig: async () => structuredClone(config), writeConfig: async (_root, value) => { config = value; } };
  const result = await ensureTools({ project: root, tools: ["runner"], apply: true, deps });
  assert.equal(result.status, "ready");
  assert.equal(result.tools.docker.status, "READY", "el runner necesita Docker primero");
  assert.deepEqual([result.tools.runner.status, result.tools.runner.rebuilt], ["READY", true]);
  assert.equal(builds.length, 1);
  assert.equal(config.execution.runners.docker.provisioned.toolchain.node.major, 22);

  // Sin Docker listo, el runner espera y lo dice.
  const sinDocker = await ensureTools({ project: root, tools: ["runner"], apply: true, deps: { ...deps, ...options("win32", machine({ elevated: false })) } });
  assert.deepEqual([sinDocker.status, sinDocker.tools.runner.status], ["pending", "PENDING"]);
  assert.match(sinDocker.tools.runner.reason, /Docker/);
});
