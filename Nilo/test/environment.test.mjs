import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runProjectCommand } from "#execution/execution";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { ENVIRONMENT_TOOLS, fixedCommandRunner, inspectEnvironment, safeEnvironment } from "#install/environment";

// R10 (13.0.0): setup se funde en init. Lo que falta del entorno lo dice init, cada cosa con para qué la usa
// Nilo y cómo tenerla, y nada se instala.

const respuestas = (tabla) => async (executable) => tabla[executable] ?? { available: false };

test("Node respeta el mínimo completo declarado por el paquete", async () => {
  for (const [version, state] of [["v20.18.9", "unsupported"], ["v20.19.0", "available"], ["v21.0.0", "available"], ["v19.99.99", "unsupported"], ["v20.19.0-rc.1", "unsupported"], [null, "unsupported"]]) {
    const report = await inspectEnvironment({ runner: respuestas({ node: { available: true, version } }) });
    assert.equal(report.tools.node.state, state, String(version));
  }
});

test("el entorno dice cada herramienta que falta o no se soporta, con su uso y cómo tenerla", async () => {
  for (const [tabla, faltan] of [
    [{ node: { available: true, version: "v22.1.0" }, git: { available: true, version: "2.45.0" }, gh: { available: true, version: "2.60.0" } }, []],
    [{ node: { available: true, version: "v18.20.0" }, git: { available: true, version: "2.45.0" } }, [["node", "unsupported"], ["gh", "missing"]]],
    [{}, [["node", "missing"], ["git", "missing"], ["gh", "missing"]]],
  ]) {
    const report = await inspectEnvironment({ runner: respuestas(tabla) });
    assert.deepEqual(Object.keys(report.tools), ENVIRONMENT_TOOLS);
    assert.deepEqual(report.missing.map((entry) => [entry.tool, entry.state]), faltan, JSON.stringify(tabla));
    for (const entry of report.missing) {
      assert.ok(entry.why.length > 10 && entry.remedy.length > 10, `${entry.tool}: dice para qué y cómo`);
    }
  }
});

// LNX1 (1.8.0): el Node de nvm sin una biblioteca del sistema salía como «no está», y quien lo acababa de instalar no tenía salida.
test("LNX1: una herramienta que está pero no arranca no se da por ausente, y se dice qué responde el sistema", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-roto-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const tool = join(parent, "programa.mjs");
  await writeFile(tool, 'console.error("aviso previo\\nlibatomic.so.1: cannot open shared object file"); process.exitCode = 127;');
  const broken = await fixedCommandRunner(process.execPath, [tool]);
  assert.deepEqual([broken.available, broken.failure], [false, "libatomic.so.1: cannot open shared object file"]);
  assert.deepEqual(await fixedCommandRunner(join(parent, "no-existe"), []), { available: false }, "lo que no está sigue siendo lo que no está");
  const report = await inspectEnvironment({ runner: respuestas({ node: broken }) });
  assert.deepEqual([report.tools.node.state, report.missing[0].state], ["broken", "broken"]);
  assert.match(report.missing[0].remedy, /no arranca.*libatomic\.so\.1/);
});

// GT1 (1.8.0): los informes de fallos se quedan en el equipo desde 1.0.22, y el aviso seguía diciendo que gh los abría.
test("GT1: que falte gh se dice con lo que hoy se hace con ella", async () => {
  const { why } = (await inspectEnvironment({ runner: respuestas({}) })).missing.find((entry) => entry.tool === "gh");
  assert.doesNotMatch(why, /harness:feedback|informes|git:identity/);
  assert.match(why, /cuenta de GitHub.*urgente.*lo demás funciona/);
});

// GT2 (1.8.0): con sólo el PATH, `gh --version` dejaba `.local/state/gh/device-id` en el proyecto que se instalaba.
test("GT2: un programa que guarda lo suyo no deja nada en el proyecto, y no recibe el resto del entorno", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-detector-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const [home, project] = [join(parent, "home"), join(parent, "proyecto")];
  await mkdir(home); await mkdir(project);
  const tool = join(parent, "programa.mjs");
  await writeFile(tool, `import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
    const home = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
    const state = join(home ?? "", ".local", "state"); mkdirSync(state, { recursive: true }); writeFileSync(join(state, "device-id"), String(process.env.UN_SECRETO));
    writeFileSync("suelto-" + process.pid + ".txt", "x"); import("node:fs").then(({ rmSync }) => rmSync("suelto-" + process.pid + ".txt")); console.log("v1.2.3");`);
  const env = { ...process.env, UN_SECRETO: "no", [process.platform === "win32" ? "USERPROFILE" : "HOME"]: home };
  const before = process.cwd();
  process.chdir(project);
  t.after(() => process.chdir(before));
  assert.deepEqual(await fixedCommandRunner(process.execPath, [tool], { env }), { available: true, version: "v1.2.3" });
  process.chdir(before);
  assert.deepEqual(await readdir(project), []);
  assert.deepEqual(await readdir(join(home, ".local", "state")), ["device-id"]);
  assert.equal(safeEnvironment(process.platform, env).UN_SECRETO, undefined);
  assert.ok(safeEnvironment("linux", { PATH: "/bin" }).HOME, "sin HOME, la que dice el sistema");
});

test("GT2: el comando de una unit tampoco deja en el árbol lo que un programa guarda suyo", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "nilo-comando-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project, name: "Comando", scm: "none" }));
  const { exit_code: code, stdout } = await runProjectCommand(project, { id: "casa", command: "node -p process.env.HOME||process.env.USERPROFILE", tree: project });
  assert.deepEqual([code, stdout.trim()], [0, homedir()]);
});

test("sin git en un proyecto con --scm none, que falte git no es una carencia", async () => {
  const report = await inspectEnvironment({ scm: "none", runner: respuestas({ node: { available: true, version: "v22.0.0" } }) });
  assert.equal(report.tools.git.state, "missing");
  assert.deepEqual(report.missing.map((entry) => entry.tool), ["gh"]);
});

test("init informa el entorno al terminar, y setup:plan y setup:apply responden que se fundieron en init", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "nilo-entorno-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const init = spawnSync(process.execPath, [cli, "init", "--project", project, "--scm", "none"], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /^ENTORNO: (?:completo|falta \d+)$/m);
  // `setup` volvió en 1.7.3 con otro trabajo: el recorrido guiado en la terminal.
  for (const command of ["setup:plan", "setup:apply"]) {
    const result = spawnSync(process.execPath, [cli, command], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${command} ya no existe: nilo init .*no instala herramientas`));
  }
});
