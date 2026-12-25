import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveProject } from "#core/paths";
import { systemRun } from "#core/system";
import { autonomyStatus, installAutonomy } from "#autonomy/autonomy";
import { readMachine } from "#autonomy/machine";
import { autonomyTimer } from "#autonomy/timer";
import { cliEntry } from "#core/cli-entry";
import { probePaths, proveInstallation, runWakeProbe } from "#autonomy/install-probe";
import { doctor } from "#validation/doctor";
import { fakeClis } from "./support/fake-cli.mjs";

/**
 * U3, 22.4.1: la instalación prueba en la máquina, a través del propio timer,
 * que lo lanzado sobrevive a `wake` y que la CLI de cada cuenta y `nilo` se
 * encuentran con su entorno.
 */

async function probeFixture(t, { clis = ["claude", "nilo"] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo probe "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "proyecto"));
  const root = await resolveProject(join(directory, "proyecto"));
  const fake = await fakeClis(directory, clis);
  const env = { ...fake.env, NILO_HOME: join(directory, "nilo-home") };
  const home = join(directory, "home");
  return { directory, root, env, home };
}

test("la unidad de prueba es la hermana del timer en los tres sistemas: mismo entorno y ejecutable, wake --probe, y cómo se arranca (U3)", () => {
  const options = { home: "/home/ana", niloHome: "/home/ana/.nilo", node: "/usr/bin/node", cli: "/opt/nilo/bin/nilo.mjs", path: "/home/ana/.local/bin:/usr/bin", uid: 501 };
  const linux = autonomyTimer({ ...options, platform: "linux" });
  const [wake, , probe] = linux.files;
  assert.match(probe.path.replaceAll("\\", "/"), /\.config\/systemd\/user\/nilo-wake-probe\.service$/);
  assert.match(probe.content, /^ExecStart="\/usr\/bin\/node" "\/opt\/nilo\/bin\/nilo\.mjs" wake --probe$/m);
  const environment = (content) => content.split("\n").filter((line) => line.startsWith("Environment="));
  assert.deepEqual(environment(probe.content), environment(wake.content), "el mismo entorno que el timer");
  assert.match(probe.content, /^Type=oneshot$/m, "oneshot: systemd para su cgroup al terminar, como el del timer");
  assert.deepEqual(linux.probe, [["systemctl", ["--user", "start", "nilo-wake-probe.service"]]]);

  const mac = autonomyTimer({ ...options, platform: "darwin" });
  assert.match(mac.files[1].path.replaceAll("\\", "/"), /LaunchAgents\/dev\.nilo\.wake-probe\.plist$/);
  assert.match(mac.files[1].content, /<string>wake<\/string>\n {4}<string>--probe<\/string>/);
  assert.equal(mac.files[1].content.includes("StartInterval"), false, "sin horario propio");
  assert.deepEqual(mac.probe, [["launchctl", ["kickstart", "gui/501/dev.nilo.wake-probe"]]]);
  assert.deepEqual(mac.enable.map(([, args]) => args[2].replaceAll("\\", "/").split("/").pop()), ["dev.nilo.wake.plist", "dev.nilo.wake-probe.plist"]);

  const windows = autonomyTimer({ ...options, platform: "win32" });
  assert.deepEqual(windows.enable[1][1].slice(0, 6), ["/Create", "/TN", "Nilo\\wake-probe", "/SC", "ONCE", "/ST"]);
  assert.equal(windows.enable[1][1][windows.enable[1][1].indexOf("/TR") + 1], '"/usr/bin/node" "/opt/nilo/bin/nilo.mjs" wake --probe');
  assert.deepEqual(windows.probe, [["schtasks", ["/Run", "/TN", "Nilo\\wake-probe"]]]);
  assert.deepEqual(windows.disable.map(([, args]) => args[2]), ["Nilo\\wake", "Nilo\\wake-probe"]);
});

test("prueba verde por la CLI real: wake --probe encuentra la CLI y nilo, y su hijo late después de que wake terminó (U3)", async (t) => {
  const data = await probeFixture(t);
  await installAutonomy({ project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: data.home,
    run: () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" }), prove: async () => ({ at: new Date().toISOString(), ok: true, checks: [] }) });
  // El «timer» de la prueba arranca `nilo wake --probe` con el entorno de la máquina, como la unidad hermana.
  const timer = { probe: [[process.execPath, [cliEntry(), "wake", "--probe"]]] };
  const proof = await proveInstallation(timer, { env: data.env, run: (command, args) => systemRun(command, args, { env: data.env }), intervalMs: 100 });
  assert.equal(proof.ok, true, JSON.stringify(proof.checks));
  assert.deepEqual(proof.checks.map((check) => check.id), ["cli:claude:default", "nilo", "detach", "survives"]);
});

test("el caso del #101: si lo desacoplado muere al terminar wake, la prueba lo dice y no da la instalación por buena (U3)", async (t) => {
  const data = await probeFixture(t);
  await installAutonomy({ project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: data.home,
    run: () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" }), prove: async () => ({ at: new Date().toISOString(), ok: true, checks: [] }) });
  // Un desacople que «arranca» pero muere con su padre: nunca late.
  const dying = async () => ({ unit: "nilo-probe-x" });
  const run = () => { runWakeProbe({ env: data.env, detach: dying, afterMs: 0 }); return { code: 0, stdout: "", stderr: "" }; };
  const proof = await proveInstallation({ probe: [["systemctl", ["--user", "start", "nilo-wake-probe.service"]]] }, { env: data.env, run, timeoutMs: 400, intervalMs: 25 });
  assert.equal(proof.ok, false);
  assert.match(proof.checks.find((check) => check.id === "survives").why, /murió con él/);
});

test("CLI de la cuenta o nilo fuera del PATH del timer, el arranque fallido y el timer que no corre: cada uno con su motivo (U3)", async (t) => {
  const data = await probeFixture(t, { clis: ["git"] });
  await installAutonomy({ project: data.root, type: "server", account: "codex:default", env: data.env, platform: "linux", home: data.home,
    run: () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" }), prove: async () => ({ at: new Date().toISOString(), ok: true, checks: [] }) });
  // Aquí wake corre en este proceso, que no termina: el hijo se sustituye (el real se prueba por la CLI arriba).
  const result = await runWakeProbe({ env: data.env, detach: async () => ({ unit: null }), afterMs: 0 });
  const failed = Object.fromEntries(result.checks.filter((check) => !check.ok).map((check) => [check.id, check.why]));
  assert.match(failed["cli:codex:default"], /codex no está en el PATH del timer/);
  assert.match(failed.nilo, /nilo no está en el PATH del timer/);

  const start = await proveInstallation({ probe: [["systemctl", ["--user", "start", "nilo-wake-probe.service"]]] },
    { env: data.env, run: () => ({ code: 5, stdout: "", stderr: "Unit nilo-wake-probe.service not found." }), timeoutMs: 100 });
  assert.match(start.checks[0].why, /salió con 5: Unit nilo-wake-probe\.service not found/);
  const silent = await proveInstallation({ probe: [["schtasks", ["/Run"]]] }, { env: data.env, run: () => ({ code: 0 }), timeoutMs: 100, intervalMs: 25 });
  assert.match(silent.checks[0].why, /el timer no corrió wake --probe/);
});

test("install guarda la prueba y no da installed limpio si falla; status y doctor la muestran y doctor --probe la repite (U3)", async (t) => {
  const data = await probeFixture(t);
  const failing = async () => ({ at: "2026-11-24T10:00:00.000Z", ok: false, checks: [{ id: "survives", ok: false, why: "lo que lanzó wake murió con él" }] });
  const run = () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" });
  const installed = await installAutonomy({ project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: data.home, run, prove: failing });
  assert.equal(installed.status, "probe-failed");
  assert.match(installed.why, /survives: lo que lanzó wake murió con él.*nilo doctor --probe/);
  assert.deepEqual((await readMachine(data.env)).probe, await failing());
  assert.equal((await autonomyStatus({ env: data.env, platform: "linux", home: data.home, run })).probe.ok, false);

  const previous = { NILO_HOME: process.env.NILO_HOME };
  process.env.NILO_HOME = data.env.NILO_HOME;
  t.after(() => { if (previous.NILO_HOME === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous.NILO_HOME; });
  const before = (await doctor(data.root)).checks.find((check) => check.id === "autonomy-probe");
  assert.equal(before.status, "WARN");
  assert.match(before.detail, /falló: survives/);
  const repeated = (await doctor(data.root, { probe: true, reprove: async () => ({ at: "2026-11-24T11:00:00.000Z", ok: true, checks: [] }) })).checks.find((check) => check.id === "autonomy-probe");
  assert.equal(repeated.status, "PASS");
  assert.equal(probePaths(data.env).directory.startsWith(data.env.NILO_HOME), true);
});
