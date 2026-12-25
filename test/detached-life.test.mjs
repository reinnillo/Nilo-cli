import test from "node:test";
import assert from "node:assert/strict";
import { DETACHED_UNIT_ENV, NILO_BIN, detachNilo, detachPlan, detachSupervisor, runnerOf, userManagerAvailable } from "#agents/external-agents";

/**
 * U1, 22.4.1: lo desacoplado vive donde no lo mata el trabajo del sistema que
 * lo lanzó. Con gestor de usuario de systemd, en una unidad transitoria propia;
 * sin él, el desacople de proceso de 21.5.0. La decisión es del gestor
 * observado, no de quién lanza.
 */

/** Un sistema falso: responde a `systemctl --user` según haya gestor y registra cada llamada. */
function fakeSystem({ userManager = true, systemdRun = 0 } = {}) {
  const calls = [];
  const run = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env ?? null });
    if (command === "systemctl") return { code: userManager ? 0 : 1, stdout: userManager ? "Version=255\n" : "", stderr: userManager ? "" : "Failed to connect to bus" };
    if (command === "systemd-run") return { code: systemdRun, stdout: "", stderr: systemdRun ? "Failed to start transient service unit: Access denied" : "" };
    return { code: 127, stdout: "", stderr: "no existe" };
  };
  return { run, calls };
}

// Los orígenes que fallaban en el #101 y sus vecinos: un servicio de systemd, una sesión SSH, la sesión de un host.
const ORIGINS = {
  servicio: { INVOCATION_ID: "0123abcd", PATH: "/usr/bin" },
  ssh: { SSH_CONNECTION: "10.0.0.2 5000 10.0.0.3 22", PATH: "/usr/bin" },
  host: { CLAUDECODE: "1", PATH: "/home/p/.local/bin:/usr/bin" },
};
const LAUNCHES = {
  unattended: { args: ["unattended:supervise", "--run", "una-abc-123456", "--project", "/srv/p"], unit: "nilo-unattended-una-abc-123456" },
  external: { args: ["external:supervise", "--run", "ext-abc-123456", "--project", "/srv/p"], unit: "nilo-external-ext-abc-123456" },
};

test("con gestor de usuario, lo desacoplado arranca en su unidad transitoria con su log y el entorno por nombre, desde cualquier origen (U1)", async () => {
  for (const [origin, env] of Object.entries(ORIGINS)) {
    for (const [kind, launch] of Object.entries(LAUNCHES)) {
      const system = fakeSystem();
      const started = await detachNilo(launch.args, "/srv/p/supervisor.log", { ...env, [DETACHED_UNIT_ENV]: "nilo-heredada" }, { unit: launch.unit, platform: "linux", run: system.run });
      assert.deepEqual(started, { unit: launch.unit }, `${kind} desde ${origin}`);
      const call = system.calls.find((entry) => entry.command === "systemd-run");
      assert.ok(call, `${kind} desde ${origin} va por systemd-run`);
      assert.deepEqual(call.args.slice(0, 8), ["--user", "--collect", "--quiet", `--unit=${launch.unit}`, "-p", "StandardOutput=null", "-p", "StandardError=append:/srv/p/supervisor.log"]);
      assert.deepEqual(call.args.slice(-launch.args.length - 2), [process.execPath, NILO_BIN, ...launch.args]);
      assert.ok(call.args.includes(`--setenv=${DETACHED_UNIT_ENV}`) && call.args.includes("--setenv=PATH"), "el entorno de quien lanza pasa por nombre");
      assert.ok(!call.args.some((arg) => arg.includes("/usr/bin")), "los valores del entorno no van en la línea de comandos");
      assert.equal(call.env[DETACHED_UNIT_ENV], launch.unit, "el supervisor se entera de su unidad, no de la de quien lo lanzó");
      assert.equal(call.env.PATH, env.PATH);
    }
  }
});

test("sin gestor de usuario, en Windows y en macOS lo desacoplado es un proceso fuera del árbol: no hay cgroup que lo mate (U1)", () => {
  const base = { unit: "nilo-unattended-una-abc-123456", log: "/l", args: ["x"] };
  assert.deepEqual(detachPlan({ ...base, platform: "linux", userManager: false }), { kind: "process" });
  assert.deepEqual(detachPlan({ ...base, platform: "win32", userManager: true }), { kind: "process" });
  assert.deepEqual(detachPlan({ ...base, platform: "darwin", userManager: true }), { kind: "process" });
  const system = fakeSystem({ userManager: false });
  assert.equal(userManagerAvailable({ platform: "linux", run: system.run }), false);
  assert.equal(userManagerAvailable({ platform: "linux", run: fakeSystem().run }), true);
  assert.equal(userManagerAvailable({ platform: "win32", run: fakeSystem().run }), false, "fuera de Linux no se pregunta");
  assert.throws(() => detachPlan({ ...base, unit: "nilo unidad/rota", platform: "linux", userManager: true }), /DETACH-UNIT-INVALID/);
});

test("si systemd-run falla, el lanzamiento falla con su motivo y no se intenta por otro camino (U1)", async () => {
  for (const launch of Object.values(LAUNCHES)) {
    const system = fakeSystem({ systemdRun: 1 });
    await assert.rejects(detachNilo(launch.args, "/l", ORIGINS.servicio, { unit: launch.unit, platform: "linux", run: system.run }), /systemd-run --user no arrancó la unidad .*Access denied/);
    assert.deepEqual(system.calls.map((call) => call.command), ["systemctl", "systemd-run"], "ni un segundo systemd-run ni un proceso suelto");
  }
});

test("el supervisor de un run externo vive en nilo-external-<run> y se nombra con su unidad (U1)", async () => {
  const system = fakeSystem();
  await detachSupervisor("/srv/p", "ext-abc-123456", ORIGINS.host, { platform: "linux", run: system.run });
  assert.ok(system.calls.find((call) => call.command === "systemd-run").args.includes("--unit=nilo-external-ext-abc-123456"));
  assert.deepEqual(runnerOf({ [DETACHED_UNIT_ENV]: "nilo-external-ext-abc-123456" }).unit, "nilo-external-ext-abc-123456");
  assert.equal("unit" in runnerOf({}), false, "fuera de una unidad no se inventa una");
});
