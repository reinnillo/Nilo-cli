import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimBlock, claimWorkItem, listClaims } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { MAX_DEBUG_SESSIONS, developerBrief, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun }
  from "#execution/code-run";
import { auditBlock } from "#execution/block-audit";
import { blockAuditState } from "#work/block-state";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, UNIT, agotarRondas, auditarBloque, claimVivo, delegar, ejecuta, ejecutar, gitIn, proyecto, reclamar } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";

/**
 * Debugger a demanda (N2, 9.0.0): developer, auditor u orchestrator lo piden
 * sobre una unit de código en desarrollo, esperando auditoría o escalada, sea
 * cual sea su riesgo o su bloque. La sesión no gasta ronda, vuelve a quien la
 * pidió y el run tiene 2; la tercera apertura lleva la unit al planner. Hasta
 * 8.1.0 sólo se abría desde ESCALATED y sólo se reclamaba desde BLOCKED. La fase
 * no entra en la familia: el código sólo vive en `desarrollo`, y el debugger no
 * se asigna, así que ningún tipo de fase lo admite o lo rechaza.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-debugger-on-demand-${process.pid}`);

const INITIATIVE = "debugger-demanda";
const BLOCK = `${INITIATIVE}/B-000`;
const LETRAS = ["a", "b", "c"];
const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE" };
const RAZON = "la aceptación falla y no sé por qué";

/** Un bloque de tres units de código con write-sets disjuntos y el riesgo dado. */
async function bloque(t, name, risk) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-debugger-demanda-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of LETRAS) await mkdir(join(created, "src", letra), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Debugger a demanda" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const units = [];
  for (const [index, letra] of LETRAS.entries()) {
    const area = `src/${letra}/**`;
    const unit = { ...CODE_UNIT, title: `Construir el helper ${letra}`, scope: { read_paths: [area], write_paths: [area], forbidden_paths: [], max_files_changed: 5 },
      implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
    const placement = index === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"] }
      : { phase: "P-000", block: "B-000" };
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
      kind: "code", risk, readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", ...placement });
    units.push(item.id);
    await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  return { root, units };
}

let entregas = 0;
async function entregar(root, unit, letra) {
  if (!(await readCodeRun(root, unit).catch(() => null))) await startCodeRun({ project: root, workItemId: unit });
  const claim = await claimWorkItem({ project: root, id: unit, owner: `dev-${letra}`, role: "developer", ttlSeconds: 900 });
  const path = `src/${letra}/helper.mjs`;
  await writeFile(join(root, path), `export const helper = ${entregas += 1};\n`, "utf8");
  return recordDeveloperRound({ project: root, id: unit, agentId: `dev-${letra}`, claimId: claim.claim_id,
    delegationId: await delegar(root, `dev-${letra}`, "developer", unit),
    response: { summary: `Construido el helper ${letra}`, files_changed: [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

/** El auditor toma el bloque; con `fallan`, esas units reprueban. */
async function auditar(root, units, fallan = []) {
  const claim = await claimBlock({ project: root, block: BLOCK, owner: "aud-bloque", role: "auditor", ttlSeconds: 900 });
  const checks = claim.work_item_ids.map((unit) => ({ unit, ...(fallan.includes(unit) ? FAIL_CHECK : { ...FAIL_CHECK, status: "PASS" }) }));
  return auditBlock({ project: root, block: BLOCK, agentId: "aud-bloque", claimId: claim.claim_id,
    delegationId: await delegar(root, "aud-bloque", "auditor", units[0], { block: BLOCK, units: claim.work_item_ids }), checkResults: checks,
    runCommand: async ({ command }) => ({ exit_code: 0, stdout: "ok", stderr: "", command }) });
}

/**
 * Cada origen deja la unit `b` en su estado y devuelve quién la pide: el titular
 * del claim con su `claimId`, o el orchestrator sin él.
 */
const ORIGENES = {
  "desarrollo sin claim": async ({ root, units }) => {
    await startCodeRun({ project: root, workItemId: units[1] });
    return { from: "DEVELOPING", requestedBy: "orchestrator", claimId: null, vuelve: "DEVELOPING" };
  },
  "desarrollo con el claim del developer": async ({ root, units }) => {
    await startCodeRun({ project: root, workItemId: units[1] });
    const claim = await claimWorkItem({ project: root, id: units[1], owner: "dev-b", role: "developer", ttlSeconds: 900 });
    // Sin su credencial, nadie se lo quita: se rechaza sin tocar el run.
    await assert.rejects(openDebuggingTask({ project: root, id: units[1], reason: RAZON }), /CODE-DEBUG-UNIT-CLAIMED: .*dev-b \(developer\)/);
    assert.equal((await readCodeRun(root, units[1])).state, "DEVELOPING");
    return { from: "DEVELOPING", requestedBy: "developer", claimId: claim.claim_id, vuelve: "DEVELOPING" };
  },
  "auditoría del bloque con las hermanas esperando": async ({ root, units }) => {
    for (const [index, unit] of units.entries()) await entregar(root, unit, LETRAS[index]);
    const claim = await claimBlock({ project: root, block: BLOCK, owner: "aud-bloque", role: "auditor", ttlSeconds: 900 });
    return { from: "AUDITING", requestedBy: "auditor", claimId: claim.claim_id, vuelve: "AUDITING", bloque: true };
  },
  "escalada tras agotar las rondas": async ({ root, units }) => {
    for (const [index, unit] of units.entries()) await entregar(root, unit, LETRAS[index]);
    for (let ronda = 1; ronda <= 3; ronda += 1) {
      await auditar(root, units, [units[1]]);
      if (ronda < 3) await entregar(root, units[1], "b");
    }
    assert.equal((await readCodeRun(root, units[1])).state, "ESCALATED");
    return { from: "ESCALATED", requestedBy: "orchestrator", claimId: null, vuelve: "AUDITING", sinRazon: true };
  },
};

const OTRO = { DEVELOPING: "AUDITING", AUDITING: "DEVELOPING" };

test("el debugger se pide desde cada estado activo, en cada riesgo y dentro de un bloque, sin gastar ronda y volviendo a quien lo pidió", async (t) => {
  for (const risk of ["low", "medium", "high"]) {
    for (const [origen, preparar] of Object.entries(ORIGENES)) {
      await t.test(`${risk}: ${origen}`, async (st) => {
        const data = await bloque(st, `${risk}-${origen.replaceAll(" ", "-")}`.slice(0, 60), risk);
        const target = data.units[1];
        const caso = await preparar(data);
        const before = await readCodeRun(data.root, target);
        const abierto = await openDebuggingTask({ project: data.root, id: target, claimId: caso.claimId, reason: caso.sinRazon ? null : RAZON });
        const opening = abierto.transitions.at(-1);
        assert.deepEqual([abierto.state, opening.event, opening.from, opening.requested_by], ["DEBUGGING", "open-debug", caso.from, caso.requestedBy]);
        assert.equal(abierto.round, before.round, "abrir la depuración no gasta ronda");
        assert.equal((await getWorkItem(data.root, target)).item.status, "BLOCKED", "la unit queda donde el debugger la reclama");
        assert.equal(await claimVivo(data.root, target), null, "quien lo pidió soltó su claim al abrir");
        if (caso.bloque) {
          assert.deepEqual((await listClaims(data.root)).filter((claim) => claim.block === BLOCK), [], "el auditor soltó el bloque entero");
          const estado = await blockAuditState(data.root, BLOCK);
          assert.deepEqual([estado.ready, estado.working, estado.awaiting.includes(target)], ["audit", [target], false], "sólo espera la unit que se depura");
        }

        const debuggerClaim = await claimWorkItem({ project: data.root, id: target, owner: "dbg-b", role: "debugger", ttlSeconds: 900 });
        const delegationId = await delegar(data.root, "dbg-b", "debugger", target);
        const record = (outcome) => recordDebuggerRound({ project: data.root, id: target, agentId: "dbg-b", claimId: debuggerClaim.claim_id,
          delegationId, diagnosis: DIAGNOSIS, outcome });
        await assert.rejects(record(OTRO[caso.vuelve]), new RegExp(`CODE-DEBUG-OUTCOME-INVALID: ${OTRO[caso.vuelve]} no está en ${caso.vuelve}\\|FAILED`));
        assert.equal((await readCodeRun(data.root, target)).debug_rounds.length, 0, "un outcome de otro origen no escribe nada");
        await writeFile(join(data.root, "src", "b", "arreglo.mjs"), "export const arreglo = 1;\n", "utf8");
        const vuelto = await record(caso.vuelve);
        assert.deepEqual([vuelto.state, vuelto.round], [caso.vuelve, before.round], "vuelve a su origen en la misma ronda");
        assert.equal(await claimVivo(data.root, target), null, "code:run:debug suelta el claim del debugger");
        assert.equal((await getWorkItem(data.root, target)).item.status, caso.vuelve === "DEVELOPING" ? "READY" : "AWAITING_AUDIT");
        if (caso.vuelve === "DEVELOPING") {
          const brief = await developerBrief({ project: data.root, id: target });
          assert.match(brief.prompt, /## Diagnóstico del debugger/);
          assert.ok(brief.prompt.includes(DIAGNOSIS.cause), "el developer recibe el diagnóstico en su ronda");
        }
        if (caso.bloque) assert.equal((await blockAuditState(data.root, BLOCK)).ready, "audit", "con la unit de vuelta, el bloque se audita");

        // La segunda sesión, a demanda desde donde volvió; la tercera ya no se abre: decide el planner.
        await openDebuggingTask({ project: data.root, id: target, reason: RAZON });
        assert.equal((await readCodeRun(data.root, target)).state, "DEBUGGING");
        const segundo = await claimWorkItem({ project: data.root, id: target, owner: "dbg-b", role: "debugger", ttlSeconds: 900 });
        await recordDebuggerRound({ project: data.root, id: target, agentId: "dbg-b", claimId: segundo.claim_id,
          delegationId: await delegar(data.root, "dbg-b", "debugger", target), diagnosis: DIAGNOSIS, outcome: caso.vuelve });
        const agotado = await openDebuggingTask({ project: data.root, id: target, reason: RAZON });
        assert.deepEqual([agotado.state, agotado.transitions.at(-1).event], ["FAILED", "debug-exhausted"]);
        assert.equal(agotado.transitions.filter((entry) => entry.event === "open-debug").length, MAX_DEBUG_SESSIONS);
        assert.equal(agotado.round, before.round, "ninguna sesión gastó ronda");
        assert.equal(agotado.escalation.diagnoses.length, 2, "el planner recibe los dos diagnósticos");
        assert.equal((await getWorkItem(data.root, target)).item.status, "BLOCKED");
      });
    }
  }
});

test("siguiendo a next, una sesión pedida en desarrollo pasa por el debugger, vuelve al developer y la tercera va al planner", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-debugger-next-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "unit-sola");
  await startCodeRun({ project: root, workItemId: UNIT });
  const developer = await reclamar(root, "developer");
  await openDebuggingTask({ project: root, id: UNIT, claimId: developer.claim_id, reason: RAZON });

  let step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  assert.match(step.command, /--role debugger/, "con la sesión abierta, sigue el debugger");
  assert.match(step.why, new RegExp(`la pidió developer desde DEVELOPING: ${RAZON}`));
  await ejecutar(root, step.command);
  step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  if (/^nilo claim /.test(step.command)) { await ejecutar(root, step.command); step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next; }
  assert.match(step.command, /^nilo code:run:debug .*--outcome DEVELOPING\|FAILED$/);
  assert.match(step.why, /vuelve al developer en la misma ronda \(DEVELOPING\)/);
  await ejecutar(root, step.command);
  assert.equal((await readCodeRun(root, UNIT)).state, "DEVELOPING");
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, /--role developer/, "el developer retoma su ronda");

  // Una sesión por escalación cuenta igual: con las dos gastadas, la unit la decide la sesión.
  await agotarRondas(root);
  await openDebuggingTask({ project: root, id: UNIT });
  const debuggerClaim = await reclamar(root, "debugger");
  await recordDebuggerRound({ project: root, id: UNIT, agentId: debuggerClaim.owner, claimId: debuggerClaim.claim_id,
    delegationId: await delegar(root, debuggerClaim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "AUDITING" });
  await auditarBloque(root, { checks: [FAIL_CHECK], runCommand: ejecuta({ exitCode: 1 }) });
  const terminado = await readCodeRun(root, UNIT);
  assert.equal(terminado.state, "FAILED", "un FAIL sin presupuesto tras la segunda sesión no vuelve a escalar");
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, /^nilo decision:record --id \S+ --session-id \S+ --decision TEXT$/);
});
