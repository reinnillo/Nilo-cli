import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readHistory } from "#work/history";
import { getWorkItem } from "#work/work-items";
import { openDebuggingTask, readCodeRun, startCodeRun } from "#execution/code-run";
import { unitStatusForRunState } from "#execution/code-run-status";
import { recordRoleOutcome } from "#agents/role-requirements";
import { UNIT, auditar, claimVivo, entregar, escalarRepetido, proyecto, reclamar, soltar } from "./support/code-cycle.mjs";

/**
 * Mientras el run de código de una unit está abierto, la fase de la unit la
 * decide el run (`code-run-status`). Un escritor genérico —`history:record`—
 * que registra un resultado de rol mueve la unit sin mover el run, y la
 * siguiente reconciliación la devuelve a donde el run dice (#68).
 *
 * La familia: cada rol que el run gobierna, en cada estado abierto del run, por
 * cada resultado. Todos se rechazan sin escribir nada, y nombran el comando del
 * run que registra ese resultado. El PASS del auditor de una unit kind=code se
 * rechaza antes, porque sólo lo da la auditoría que ejecuta su aceptación.
 */

/** Lo que un escritor genérico no puede cambiar: la fase, el run y el historial. */
async function estado(root) {
  const run = await readCodeRun(root, UNIT);
  return { status: (await getWorkItem(root, UNIT)).item.status, run: run.state, transitions: run.transitions.length,
    events: (await readHistory(root, UNIT))?.events.length ?? 0 };
}

async function historyRecord(root, role, outcome) {
  const claim = await claimVivo(root);
  return recordRoleOutcome({ project: root, id: UNIT, role, outcome, agentId: claim.owner, runId: `generico-${Date.now()}`,
    evidence: ["resultado registrado fuera del run"] });
}

const RUN_OWNS = /^RUN-OWNS-UNIT-TRANSITION: /;

const FILAS = [
  { nombre: "#68 history:record auditor PASS con el run en AUDITING", run: "AUDITING", comando: /nilo code:block:audit --block fixture.B-000/,
    rechazo: /^HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: /,
    preparar: async (root) => { await entregar(root); await reclamar(root, "auditor"); },
    escribir: async (root) => historyRecord(root, "auditor", "PASS") },
  { nombre: "history:record auditor FAIL con el run en AUDITING", run: "AUDITING", comando: /nilo code:block:audit --block fixture.B-000/, rechazo: RUN_OWNS,
    preparar: async (root) => { await entregar(root); await reclamar(root, "auditor"); },
    escribir: async (root) => historyRecord(root, "auditor", "FAIL") },
  { nombre: "history:record auditor BLOCKED con el run en AUDITING", run: "AUDITING", comando: /nilo code:block:audit --block fixture.B-000/, rechazo: RUN_OWNS,
    preparar: async (root) => { await entregar(root); await reclamar(root, "auditor"); },
    escribir: async (root) => historyRecord(root, "auditor", "BLOCKED") },
  // `code:run:start` pasa de PENDING a DEVELOPING en la misma transacción: es el primer estado abierto alcanzable.
  { nombre: "history:record developer COMPLETED con el run recién abierto", run: "DEVELOPING", comando: /code:run:develop/, rechazo: RUN_OWNS,
    preparar: async (root) => { await startCodeRun({ project: root, workItemId: UNIT }); await reclamar(root, "developer"); },
    escribir: async (root) => historyRecord(root, "developer", "COMPLETED") },
  { nombre: "history:record developer COMPLETED con el run en DEVELOPING tras un FAIL", run: "DEVELOPING", comando: /code:run:develop/, rechazo: RUN_OWNS,
    preparar: async (root) => { await entregar(root); await auditar(root, { result: "FAIL" }); await reclamar(root, "developer"); },
    escribir: async (root) => historyRecord(root, "developer", "COMPLETED") },
  { nombre: "history:record debugger COMPLETED con el run en ESCALATED", run: "ESCALATED", comando: /code:run:debug/, rechazo: RUN_OWNS,
    preparar: async (root) => { await escalarRepetido(root); await reclamar(root, "debugger"); },
    escribir: async (root) => historyRecord(root, "debugger", "COMPLETED") },
  { nombre: "history:record debugger COMPLETED con el run en DEBUGGING", run: "DEBUGGING", comando: /code:run:debug/, rechazo: RUN_OWNS,
    preparar: async (root) => { await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT }); },
    escribir: async (root) => historyRecord(root, "debugger", "COMPLETED") },
];

for (const fila of FILAS) {
  test(`el run abierto decide la fase: ${fila.nombre}`, async (t) => {
    const parent = await mkdtemp(join(tmpdir(), "nilo-run-owned-"));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const root = await proyecto(parent, "p");
    await fila.preparar(root);
    const antes = await estado(root);
    assert.equal(antes.run, fila.run, "la fila prepara el estado del run que declara");
    await assert.rejects(fila.escribir(root), (error) => {
      assert.match(error.message, fila.rechazo);
      assert.match(error.message, fila.comando, "nombra el comando del run que registra ese resultado");
      assert.match(error.message, /No se escribió nada/);
      return true;
    });
    assert.deepEqual(await estado(root), antes, "ni fase, ni run, ni historial");
  });
}

test("#68: tras un PASS fuera del run, la unit no vuelve atrás al reclamarla (lo que el run dice es lo que hay)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-run-owned-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "p");
  await entregar(root); await reclamar(root, "auditor");
  await assert.rejects(historyRecord(root, "auditor", "PASS"), /^Error: HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: /);
  await soltar(root);
  await reclamar(root, "auditor");
  const status = (await getWorkItem(root, UNIT)).item.status;
  const run = await readCodeRun(root, UNIT);
  assert.equal(unitStatusForRunState(run.state, status) ?? status, status,
    `la unit está en ${status} y el run en ${run.state}: la reconciliación la movería`);
  // El PASS rechazado no la saca de la auditoría: el run sigue esperando al auditor.
  assert.equal(status, "AWAITING_AUDIT");
});
