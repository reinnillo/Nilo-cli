import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptBlock } from "#execution/block-audit";
import { developerBrief, judgeDelivery, readCodeRun } from "#execution/code-run";
import { mountBlockTree } from "#execution/block-tree";
import { blockOf } from "#work/blocks";
import { readBlockRecord } from "#work/block-record";
import { listClaims } from "#work/claims";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { UNIT, FAIL_CHECK, entregar, proyecto } from "./support/code-cycle.mjs";
import { planningSession } from "./support/planning.mjs";
import { gitIn } from "./support/code-cycle.mjs";

async function caso(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-acceptance-base-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "comparacion");
  await entregar(root);
  const document = await readCodeRun(root, UNIT);
  const path = document.rounds[0].developer.diff.changed_paths[0];
  return { root, document, path, block: (await blockOf(root, UNIT)).ref, sessionId: await planningSession(root) };
}

for (const [status, candidate, base] of [
  ["PREEXISTENTE", [1, 1], 1],
  ["CAUSADO", [1, 1], 0],
  ["INESTABLE", [1, 0], 0],
  ["INESTABLE", [1, 0], 1],
]) {
  test(`BA1: ${status}, candidato ${candidate.join("/")} y base ${base}, queda registrado sin confundir la atribución`, async (t) => {
    const data = await caso(t);
    const original = await readFile(join(data.root, data.path), "utf8");
    const calls = [];
    const runCommand = async ({ tree, label }) => {
      assert.ok(tree && tree !== data.root, "sólo se compara en el árbol aislado");
      if (label.startsWith("validation:")) return { exit_code: 0 };
      const isCandidate = existsSync(join(tree, data.path));
      const index = calls.filter((entry) => entry.candidate).length;
      calls.push({ tree, candidate: isCandidate });
      const exit_code = isCandidate ? candidate[Math.min(index, 1)] : base;
      return { exit_code, stdout: "", stderr: exit_code ? "fallo de la prueba ajena token=oculto" : "" };
    };
    const result = await acceptBlock({ ...data, project: data.root, runCommand });
    const run = await readCodeRun(data.root, UNIT);
    const audit = run.rounds[0].audit;
    assert.equal(audit.acceptance_comparison.status, status);
    assert.match(audit.acceptance_comparison.scope_notice, /write-set/);
    assert.deepEqual(audit.commands.slice(0, 3).map((entry) => entry.exit_code), [...candidate, base]);
    assert.deepEqual(calls.slice(0, 3).map((entry) => entry.candidate), [true, true, false]);
    assert.equal(await readFile(join(data.root, data.path), "utf8"), original, "la comparación no toca el proyecto");
    assert.ok(calls.every(({ tree }) => !existsSync(tree)), "se retira el árbol aislado");
    assert.doesNotMatch(JSON.stringify(audit), /oculto/);
    assert.deepEqual(await listClaims(data.root), []);
    if (status === "CAUSADO") {
      assert.deepEqual([result.verdict, run.state, run.round], ["FAIL", "DEVELOPING", 2]);
      assert.equal((await developerBrief({ project: data.root, id: UNIT })).context.previous.audit_report.acceptance_comparison.status, "CAUSADO");
    } else if (status === "PREEXISTENTE") {
      assert.deepEqual([result.verdict, run.state, run.round], ["PASS", "COMPLETED", 1]);
      const followUp = (await readBlockRecord(data.root, data.block)).follow_ups.find((entry) => entry.kind === "preexisting-failure");
      assert.deepEqual(followUp.units, [UNIT]);
      assert.equal(followUp.evidence.status, "PREEXISTENTE");
    } else {
      assert.deepEqual([result.verdict, run.state, run.round], ["BLOCKED", "AUDITING", 1]);
      const step = (await nextAction({ project: data.root, sessionId: data.sessionId })).next;
      assert.match(step.do, /prueba inestable/);
      assert.doesNotMatch(step.command, /debug/);
      const recovered = await acceptBlock({ ...data, project: data.root, runCommand: async () => ({ exit_code: 0 }) });
      assert.equal(recovered.verdict, "PASS");
      const closed = await readCodeRun(data.root, UNIT);
      assert.deepEqual([closed.state, closed.round], ["COMPLETED", 1]);
      assert.equal(closed.rounds[0].held_audits[0].acceptance_comparison.status, "INESTABLE", "el nuevo juicio conserva la evidencia del bloqueo");
    }
  });
}

test("BA1: sin árbol no se compara la base ni se perdona el fallo, y se explica la limitación", async (t) => {
  const data = await caso(t);
  let calls = 0;
  const judgement = await judgeDelivery({ ...data, id: UNIT, checkResults: null,
    runCommand: async () => { calls += 1; return { exit_code: 1 }; } });
  assert.equal(calls, 1);
  assert.equal(judgement.result, "FAIL");
  assert.equal(judgement.acceptanceComparison.status, "UNAVAILABLE");
  assert.match(judgement.acceptanceComparison.reason, /árbol aislado/);
});

test("BA1: un fallo previo del comando no anula un defecto independiente que sostiene el auditor", async (t) => {
  const data = await caso(t);
  const tree = await mountBlockTree(data.root, { block: data.block, units: [{ unit: UNIT, run: data.document }] });
  try {
    const judgement = await judgeDelivery({ ...data, id: UNIT, checkResults: [FAIL_CHECK], tree: tree.path,
      runCommand: async () => ({ exit_code: 1, stderr: "prueba ajena rota" }) });
    assert.equal(judgement.acceptanceComparison.status, "PREEXISTENTE");
    assert.equal(judgement.result, "FAIL");
    assert.equal(judgement.failures[0].check, FAIL_CHECK.check);
  } finally { await tree.release(); }
});

for (const deleted of [false, true]) {
  test(`BA1: restaura rutas nuevas y ${deleted ? "borradas" : "modificadas"} aunque la ejecución de la base lance un error`, async (t) => {
    const data = await caso(t);
    const basePath = join(data.root, "src/base.mjs");
    if (deleted) await rm(basePath);
    else await writeFile(basePath, "export const base = 9;\n");
    data.document.rounds[0].developer.scope_paths = [data.path, "src/base.mjs"];
    const tree = await mountBlockTree(data.root, { block: data.block, units: [{ unit: UNIT, run: data.document }] });
    try {
      await assert.rejects(judgeDelivery({ ...data, id: UNIT, checkResults: null, tree: tree.path,
        runCommand: async ({ against }) => {
          if (against !== "base") return { exit_code: 1 };
          assert.equal(await readFile(join(tree.path, "src/base.mjs"), "utf8"), "export const base = 1;\n");
          assert.equal(existsSync(join(tree.path, data.path)), false);
          throw new Error("fallo del ejecutor al comprobar la base");
        } }), /fallo del ejecutor/);
      assert.equal(existsSync(join(tree.path, data.path)), true, "la ruta creada vuelve al candidato");
      assert.equal(existsSync(join(tree.path, "src/base.mjs")), !deleted);
      if (!deleted) assert.equal(await readFile(join(tree.path, "src/base.mjs"), "utf8"), "export const base = 9;\n");
      assert.equal(existsSync(basePath), !deleted, "el proyecto no participa en la restauración");
    } finally { await tree.release(); }
  });
}

test("BA1: si la base no guarda el contenido de lo que cambió, el fallo cuenta como siempre y lo dice, sin romper la auditoría", async (t) => {
  const data = await caso(t);
  data.document.rounds[0].developer.scope_paths = [data.path, "src/base.mjs"];
  const base = data.document.rounds[0].developer.diff?.base ?? data.document.rounds[0].developer.base ?? gitIn(data.root, ["rev-parse", "HEAD"]);
  // La base sólo conserva el hash del fichero: su objeto ya no está (una instantánea sin el contenido).
  const blob = gitIn(data.root, ["rev-parse", `${base}:src/base.mjs`]);
  await writeFile(join(data.root, "src/base.mjs"), "export const base = 9;\n");
  const tree = await mountBlockTree(data.root, { block: data.block, units: [{ unit: UNIT, run: data.document }] });
  await rm(join(data.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  try {
    let calls = 0;
    const judgement = await judgeDelivery({ ...data, id: UNIT, checkResults: null, tree: tree.path,
      runCommand: async () => { calls += 1; return { exit_code: 1, stderr: "rojo" }; } });
    assert.equal(calls, 1, "sin base con la que comparar no se repite nada");
    assert.equal(judgement.result, "FAIL");
    assert.equal(judgement.acceptanceComparison.status, "UNAVAILABLE");
    assert.match(judgement.acceptanceComparison.reason, /no guarda el contenido de src\/base\.mjs/);
  } finally { await tree.release(); }
});