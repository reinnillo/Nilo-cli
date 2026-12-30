import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptBlock } from "#execution/block-audit";
import { readCodeRun } from "#execution/code-run";
import { blockOf } from "#work/blocks";
import { blockAuditState } from "#work/block-state";
import { readBlockRecord } from "#work/block-record";
import { claimBlock, listClaims } from "#work/claims";
import { listDelegations } from "#agents/delegation-store";
import { getWorkItem } from "#work/work-items";
import { UNIT, ejecuta, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { planningSession, updateAuthorizedUnit } from "./support/planning.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

/**
 * A1 (20.0.0): un bloque sin units de riesgo alto lo cierra su aceptación con la
 * sesión del orchestrator (`code:block:accept`), por el mismo camino que la
 * auditoría y sin lanzar un auditor. Hasta 19.x todo bloque esperaba a un
 * auditor Opus, aunque su aceptación fuera un comando. La invariante: quién
 * juzga lo decide el riesgo de las units (`auditedByAgent`), en un solo sitio,
 * y `next`, el claim, el historial y el cierre lo leen igual.
 */

async function bloque(t, risk) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-accept-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, `riesgo-${risk}`, { risk });
  await entregar(root);
  return { root, block: (await blockOf(root, UNIT)).ref, sessionId: await planningSession(root) };
}

for (const risk of ["docs", "low", "medium"]) {
  test(`un bloque de riesgo ${risk} se cierra con su aceptación: next lo propone, la sesión lo cierra y nadie delega un auditor`, async (t) => {
    const { root, block, sessionId } = await bloque(t, risk);
    assert.equal((await blockAuditState(root, block)).units[0].closer, "acceptance");
    const step = (await nextAction({ project: root, sessionId })).next;
    assert.equal(step.command, `nilo code:block:accept --block ${block} --session-id ${sessionId}`);
    const head = gitIn(root, ["rev-parse", "HEAD"]);
    const result = await acceptBlock({ project: root, block, sessionId, runCommand: ejecuta() });
    assert.equal(result.verdict, "PASS");
    assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE");
    assert.equal((await readCodeRun(root, UNIT)).state, "COMPLETED");
    assert.notEqual(gitIn(root, ["rev-parse", "HEAD"]), head, "el PASS commitea como el de la auditoría");
    const [entry] = (await readBlockRecord(root, block)).entries;
    assert.deepEqual([entry.kind, entry.judged_by, entry.session_id], ["audit", "acceptance", sessionId]);
    assert.deepEqual((await listDelegations(root)).filter((delegation) => delegation.to_role === "auditor"), [], "ningún auditor");
    assert.deepEqual(await listClaims(root), [], "no queda nada tomado");
  });
}

test("una aceptación que falla devuelve la unit a su developer con la salida, sin gastar más que su ronda, y suelta el bloque", async (t) => {
  const { root, block, sessionId } = await bloque(t, "medium");
  const result = await acceptBlock({ project: root, block, sessionId, runCommand: ejecuta({ exitCode: 1, stderr: "normalizar is not a function" }) });
  assert.deepEqual([result.verdict, result.culprits], ["FAIL", [UNIT]]);
  const run = await readCodeRun(root, UNIT);
  assert.deepEqual([run.state, run.round], ["DEVELOPING", 2]);
  const audit = run.rounds[0].audit;
  assert.equal(audit.judged_by, "acceptance");
  assert.match(audit.failures[0].observed, /exit 1: normalizar is not a function/);
  assert.deepEqual(await listClaims(root), []);
});

for (const risk of ["high", "critical"]) {
  test(`un bloque con una unit de riesgo ${risk} lo juzga un auditor: la aceptación sola lo rechaza y la sesión no lo toma`, async (t) => {
    const { root, block, sessionId } = await bloque(t, risk);
    assert.equal((await blockAuditState(root, block)).units[0].closer, "auditor");
    await assert.rejects(acceptBlock({ project: root, block, sessionId, runCommand: ejecuta() }),
      new RegExp(`BLOCK-NEEDS-AUDITOR: lo entregado de ${block.replace("/", "\\/")} es de riesgo alto \\(${UNIT} \\(${risk}\\)\\)`));
    await assert.rejects(claimBlock({ project: root, block, owner: "orchestrator", role: "orchestrator" }), /BLOCK-CLAIM-EMPTY: [\s\S]*la juzga un auditor/);
    assert.match((await nextAction({ project: root, sessionId })).next.command, new RegExp(`^nilo delegation:add --session-id \\S+ --block ${block.replace("/", "\\/")} --role auditor `));
    assert.equal((await readCodeRun(root, UNIT)).state, "AUDITING", "el rechazo no toca el run");
  });
}

test("subir el riesgo de una unit de su bloque lleva el cierre al auditor", async (t) => {
  const { root, block } = await bloque(t, "medium");
  assert.equal((await blockAuditState(root, block)).units[0].closer, "acceptance");
  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { risk: "high" }, reason: "La unit toca cobros y el propietario sube su riesgo" });
  assert.equal((await blockAuditState(root, block)).units[0].closer, "auditor");
});

test("S1 (20.1.0): la aceptación y la suite del bloque corren sin el trabajo a medias de otras units y con lo que entregaron las suyas", async (t) => {
  const { root, block, sessionId } = await bloque(t, "medium");
  const delivered = (await readCodeRun(root, UNIT)).rounds[0].developer.diff.changed_paths;
  // Otra unit, de otro bloque del mismo repo, deja un fichero a medias que rompe el lint.
  await mkdir(join(root, "web"), { recursive: true });
  await writeFile(join(root, "web", "roto.mjs"), "export const = ;\n", "utf8");
  const trees = [];
  const lint = async ({ tree, command }) => {
    trees.push(tree);
    const broken = existsSync(join(tree ?? root, "web", "roto.mjs"));
    const missing = delivered.filter((path) => !existsSync(join(tree ?? root, path)));
    const failed = broken || missing.length > 0;
    return { exit_code: failed ? 1 : 0, stdout: "", stderr: failed ? `${command}: ${broken ? "web/roto.mjs no parsea" : `falta ${missing.join(", ")}`}` : "",
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null };
  };
  const result = await acceptBlock({ project: root, block, sessionId, runCommand: lint });
  assert.equal(result.verdict, "PASS", JSON.stringify(result.findings));
  assert.ok(trees.length >= 2, "la aceptación de la unit y las validaciones del proyecto");
  assert.ok(trees.every((tree) => typeof tree === "string" && tree !== root), "todas en el árbol del bloque");
  assert.ok(trees.every((tree) => !existsSync(tree)), "el árbol se quita al terminar");
  assert.equal(await readFile(join(root, "web", "roto.mjs"), "utf8"), "export const = ;\n", "lo ajeno sigue donde estaba");
});

// F1 (22.8.0): una unit de código puede ser una reorganización. Conserva el
// comportamiento, y su aceptación pasa en la base y en el candidato, en el
// mismo árbol aislado del bloque.
async function reorganizacion(t, { baseRota = false, candidatoRoto = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-refactor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "reorganiza", { risk: "medium" });
  const { CODE_UNIT } = await import("./support/code-cycle.mjs");
  await updateAuthorizedUnit({ project: root, id: UNIT, reason: "La unit es una reorganización del helper",
    spec: { code_unit: { ...CODE_UNIT, intent: "refactor", objective: { ...CODE_UNIT.objective, non_goals: ["Cambiar el comportamiento del helper"] } } } });
  if (baseRota) {
    await writeFile(join(root, "src", "base.mjs"), "export const base = 1; // ROTO\n", "utf8");
    gitIn(root, ["add", "src"]); gitIn(root, ["commit", "-qm", "base rota"]);
  }
  await writeFile(join(root, "src", "base.mjs"), candidatoRoto ? "export const base = 2; // ROTO\n" : "export const base = 2;\n", "utf8");
  await entregar(root);
  const vistos = [];
  const runCommand = async ({ tree }) => {
    const content = (await readFile(join(tree ?? root, "src", "base.mjs"), "utf8")).replaceAll("\r\n", "\n");
    vistos.push(content);
    const failed = content.includes("ROTO");
    return { exit_code: failed ? 1 : 0, stdout: "", stderr: failed ? "base.mjs: la prueba falla" : "", started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(), enforcement: null };
  };
  const block = (await blockOf(root, UNIT)).ref;
  const result = await acceptBlock({ project: root, block, sessionId: await planningSession(root), runCommand });
  return { root, result, vistos, audit: (await readCodeRun(root, UNIT)).rounds[0].audit };
}

test("una reorganización verde en la base y en el candidato pasa, y su veredicto muestra su peso (F1)", async (t) => {
  const { result, vistos, audit } = await reorganizacion(t);
  assert.equal(result.verdict, "PASS", JSON.stringify(result.findings));
  assert.equal(vistos[0], "export const base = 1;\n", "primero la base");
  assert.equal(vistos[1], "export const base = 2;\n", "después el candidato, con lo de la entrega de vuelta");
  assert.deepEqual(audit.commands.map((command) => command.against ?? "candidate"), ["candidate", "base"]);
  assert.ok(audit.weight.some((file) => file.path === "src/base.mjs" && file.lines_before === 1 && file.lines_after === 1));
});

test("una reorganización verde en la base y roja en el candidato reprueba por el candidato (F1)", async (t) => {
  const { result, audit } = await reorganizacion(t, { candidatoRoto: true });
  assert.equal(result.verdict, "FAIL");
  assert.equal(audit.failures.some((failure) => /REFACTOR-BASE-RED/.test(failure.check)), false);
  assert.match(audit.failures[0].observed, /exit 1/);
});

test("una reorganización roja en la base no puede probar que conserva nada: REFACTOR-BASE-RED (F1)", async (t) => {
  const { result, audit } = await reorganizacion(t, { baseRota: true });
  assert.equal(result.verdict, "FAIL");
  const failure = audit.failures.find((entry) => /REFACTOR-BASE-RED/.test(entry.check));
  assert.match(failure.observed, /en la base terminó con exit 1: base\.mjs: la prueba falla/);
  assert.match(failure.recommendation, /unit change previa/);
});

test("RO1: una reorganización se compara con el proyecto entero como era, no con sus ficheros viejos junto a los nuevos de otra tarea", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-refactor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "vecina", { risk: "medium" });
  const { CODE_UNIT } = await import("./support/code-cycle.mjs");
  await updateAuthorizedUnit({ project: root, id: UNIT, reason: "La unit es una reorganización del helper",
    spec: { code_unit: { ...CODE_UNIT, intent: "refactor", objective: { ...CODE_UNIT.objective, non_goals: ["Cambiar el comportamiento del helper"] } } } });
  await writeFile(join(root, "src", "base.mjs"), "export const nuevo = 1;\n", "utf8");
  await entregar(root);
  // Otra tarea guarda en medio un fichero que ya usa lo nuevo: con el base.mjs viejo al lado nunca estuvo en el proyecto.
  await mkdir(join(root, "otra"), { recursive: true });
  await writeFile(join(root, "otra", "usa.mjs"), 'import { nuevo } from "../src/base.mjs";\n', "utf8");
  gitIn(root, ["add", "otra"]); gitIn(root, ["commit", "-qm", "otra tarea"]);
  const vistos = [];
  const runCommand = async ({ tree, against }) => {
    const usa = existsSync(join(tree, "otra", "usa.mjs"));
    const exit_code = usa && !(await readFile(join(tree, "src", "base.mjs"), "utf8")).includes("nuevo") ? 1 : 0;
    vistos.push([against, usa, exit_code]);
    return { exit_code, stdout: "", stderr: exit_code ? "no exporta nuevo" : "" };
  };
  const block = (await blockOf(root, UNIT)).ref;
  const result = await acceptBlock({ project: root, block, sessionId: await planningSession(root), runCommand });
  assert.deepEqual(vistos.slice(0, 2), [["base", false, 0], ["candidate", true, 0]]);
  assert.equal(result.verdict, "PASS", JSON.stringify(result.findings));
});

test("BA1: una reorganización roja en ambos sigue reprobando aunque el comando sea PREEXISTENTE", async (t) => {
  const { result, audit } = await reorganizacion(t, { baseRota: true, candidatoRoto: true });
  assert.equal(result.verdict, "FAIL");
  assert.equal(audit.acceptance_comparison.status, "PREEXISTENTE");
  assert.ok(audit.failures.some((entry) => /REFACTOR-BASE-RED/.test(entry.check)));
});

test("una unit change sigue corriendo su aceptación sólo sobre el candidato (F1)", async (t) => {
  const { root, block, sessionId } = await bloque(t, "medium");
  const result = await acceptBlock({ project: root, block, sessionId, runCommand: ejecuta() });
  assert.equal(result.verdict, "PASS");
  const audit = (await readCodeRun(root, UNIT)).rounds[0].audit;
  assert.equal(audit.commands.length, 1);
  assert.equal("weight" in audit, false);
});
