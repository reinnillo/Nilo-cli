import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ENVIRONMENT_TOOLS, inspectEnvironment } from "#install/environment";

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

// GT1 (1.8.0): los informes de fallos se quedan en el equipo desde 1.0.22, y el aviso seguía diciendo que gh los abría.
test("GT1: que falte gh se dice con lo que hoy se hace con ella", async () => {
  const { why } = (await inspectEnvironment({ runner: respuestas({}) })).missing.find((entry) => entry.tool === "gh");
  assert.doesNotMatch(why, /harness:feedback|informes|git:identity/);
  assert.match(why, /cuenta de GitHub.*urgente.*lo demás funciona/);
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
    assert.match(result.stderr, new RegExp(`${command} se retiró en 13\.0\.0: nilo init .*no instala herramientas`));
  }
});
