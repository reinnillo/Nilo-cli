import test from "node:test";
import assert from "node:assert/strict";
import { assertPlanSignals, planSignals, sharesAcceptance } from "#work/plan-lint";

/**
 * PL1: la revisión del plan cruza cada unit con las demás abiertas de su
 * initiative. Cada señal con su familia de casos: lo que la dispara, lo que la
 * ordena o la acota, y cuándo bloquea.
 */

const GRAFO = { packages: [{ name: "raiz", path: "." }, { name: "web", path: "apps/web" }, { name: "api", path: "apps/api" }] };

function unit(id, { command = `node --test test/${id}.test.mjs`, writes = [`src/${id}/**`], reads = writes, risk = "medium", depends = [],
  isolated = null, independent = [], status = "READY", kind = "code" } = {}) {
  return { id, kind, status, risk, depends_on: depends, write_set: writes, read_set: reads,
    ...(kind === "code" ? { code_unit: { scope: { read_paths: reads, write_paths: writes }, acceptance: { test_command: command } },
      execution_profile: { acceptance: { ...(isolated ? { isolated: { reason: isolated } } : {}) },
        ...(independent.length ? { independent_of: independent } : {}) } } : {}) };
}

const señales = async (items, units = items) => planSignals(".", { units, items, graph: GRAFO });
const de = (signals, id, signal) => signals.filter((entry) => entry.unit === id && entry.signal === signal);

test("PL1: acceptance-broad cuando la aceptación corre desde la raíz sin nombrar el paquete de su write-set", async () => {
  for (const [command, broad] of [
    ["npm test", true], ["node --test", true], ["npm test --workspaces", true],
    ["node --test apps/web/test", false], ["npm test --workspace=web", false], ["npm test -w web", false], ["pnpm --filter web test", false],
  ]) {
    const signals = await señales([unit("U-1", { command, writes: ["apps/web/src/a.mjs"] })]);
    assert.equal(de(signals, "U-1", "acceptance-broad").length, broad ? 1 : 0, command);
  }
  // En la raíz, o abarcando varios paquetes, no hay un paquete más estrecho que nombrar.
  assert.deepEqual(de(await señales([unit("U-1", { command: "npm test", writes: ["src/a.mjs"] })]), "U-1", "acceptance-broad"), []);
  assert.deepEqual(de(await señales([unit("U-1", { command: "npm test", writes: ["apps/web/a.mjs", "apps/api/b.mjs"] })]), "U-1", "acceptance-broad"), []);
});

test("PL1: acceptance-collision entre units no ordenadas con el mismo comando y write-sets disjuntos", async () => {
  const a = unit("U-A", { command: "npm test" });
  const b = unit("U-B", { command: "npm test" });
  let signals = await señales([a, b]);
  assert.equal(de(signals, "U-A", "acceptance-collision").length, 1);
  assert.match(de(signals, "U-A", "acceptance-collision")[0].detail, /U-B/);
  // Ordenadas, con write-sets que se pisan (el lote ya las separa), con otro comando o cerrada la otra: nada.
  for (const other of [unit("U-B", { command: "npm test", depends: ["U-A"] }), unit("U-B", { command: "npm test", writes: ["src/U-A/x.mjs"] }),
    unit("U-B"), unit("U-B", { command: "npm test", status: "DONE" })]) {
    signals = await señales([a, other], [a]);
    assert.deepEqual(de(signals, "U-A", "acceptance-collision"), [], JSON.stringify(other));
  }
  // Una aceptación declarada aislada la justifica, y el lote las deja salir juntas.
  const aislada = unit("U-B", { command: "npm test", isolated: "la suite de U-B sólo lee sus fixtures" });
  signals = await señales([a, aislada], [a]);
  assert.match(de(signals, "U-A", "acceptance-collision")[0].justified, /fixtures/);
  assert.equal(sharesAcceptance(a, b), true);
  assert.equal(sharesAcceptance(a, aislada), false);
});

test("PL1: acceptance-template avisa con más de tres units del mismo comando, y nunca bloquea", async () => {
  const items = ["U-1", "U-2", "U-3", "U-4"].map((id) => unit(id, { command: "npm test", risk: "high", isolated: "aislada de verdad" }));
  const signals = await señales(items);
  assert.equal(signals.filter((entry) => entry.signal === "acceptance-template").length, 4);
  assert.ok(signals.every((entry) => !entry.blocking));
  assert.equal((await señales(items.slice(0, 3))).filter((entry) => entry.signal === "acceptance-template").length, 0);
});

test("PL1: missing-dependency cuando una unit lee lo que otra escribe sin estar ordenadas", async () => {
  const lectora = (extra = {}) => unit("U-L", { writes: ["src/l/**"], reads: ["src/l/**", "src/e/api.mjs"], ...extra });
  const escritora = unit("U-E", { writes: ["src/e/**"] });
  assert.equal(de(await señales([lectora(), escritora]), "U-L", "missing-dependency").length, 1);
  assert.deepEqual(de(await señales([lectora({ depends: ["U-E"] }), escritora]), "U-L", "missing-dependency"), []);
  // Transitivamente ordenadas también.
  const medio = unit("U-M", { depends: ["U-E"] });
  assert.deepEqual(de(await señales([lectora({ depends: ["U-M"] }), medio, escritora]), "U-L", "missing-dependency"), []);
  // Un patrón del proyecto entero no dice qué lee.
  assert.deepEqual(de(await señales([lectora({ reads: ["**"] }), escritora]), "U-L", "missing-dependency"), []);
  const justificada = de(await señales([lectora({ risk: "high", independent: [{ unit: "U-E", reason: "sólo lee la firma pública, que no cambia" }] }), escritora]),
    "U-L", "missing-dependency")[0];
  assert.equal(justificada.blocking, false);
  assert.match(justificada.justified, /firma pública/);
});

test("PL1: en riesgo alto bloquean broad, collision y missing-dependency; en bajo y medio sólo avisan", async () => {
  for (const [risk, blocking] of [["low", false], ["medium", false], ["high", true], ["critical", true], ["l5", true]]) {
    const items = [unit("U-A", { command: "npm test", risk, writes: ["apps/web/a.mjs"], reads: ["apps/web/a.mjs", "apps/api/**"] }),
      unit("U-B", { command: "npm test", writes: ["apps/api/b.mjs"] })];
    const signals = (await señales(items, [items[0]])).filter((entry) => entry.unit === "U-A");
    assert.deepEqual(signals.map((entry) => entry.signal).sort(), ["acceptance-broad", "acceptance-collision", "missing-dependency"], risk);
    assert.ok(signals.every((entry) => entry.blocking === blocking), risk);
    if (blocking) assert.throws(() => assertPlanSignals(signals), (error) => /^PLAN-LINT-ACCEPTANCE-BROAD/.test(error.message) && error.signals.length === 3);
    else assert.doesNotThrow(() => assertPlanSignals(signals));
  }
});
