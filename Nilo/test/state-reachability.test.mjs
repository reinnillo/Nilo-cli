import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { getWorkItem, updateWorkItem, workItemConstants } from "#work/work-items";
import { recordHistory } from "#work/history";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_RUN_STATES, openDebuggingTask, readCodeRun, recordDebuggerRound, startCodeRun } from "#execution/code-run";
import { unitStatusForRunState } from "#execution/code-run-status";
import { sendFeedback } from "#runtime/harness-feedback";
import { ROLE_IDS } from "#agents/roles";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { ACTORS, DIAGNOSIS, DISCOVERY_L5, RETEST_L5, UNIT, auditar, certificar, claimHeredado, claimVivo, completadoPorDebugger,
  completadoPorInfraestructura, delegar, ejecutar, entregar, escalarRepetido, parsear, proyecto, reclamar, soltar, vencer } from "./support/code-cycle.mjs";

/**
 * Alcanzabilidad: ningún estado puede quedarse sin quién lo continúe.
 *
 * El defecto que motiva esta prueba pasó entera la suite: el run escalaba a un
 * estado cuya unit ningún rol podía reclamar, y el ciclo se paraba sin rol que
 * lo siguiera. Cada caso individual estaba probado; lo que faltaba era la
 * pregunta general. Se comprueba por la API pública, no leyendo la tabla de
 * permisos, porque la tabla no es lo que se rompe: lo que se rompe es la
 * combinación de la tabla con el estado que otro módulo escribe.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reachability-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Reachability" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ALCANCE", goal: "Unit de prueba de alcanzabilidad",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  // Una unit no aparece en AWAITING_AUDIT por generación espontánea: llega ahí
  // porque alguien entregó algo que auditar, y el auditor se admite contra ese
  // evento, no contra el estado. Reproducir esa entrega es parte de la premisa;
  // forzar el estado sin ella probaría una situación que el flujo no produce.
  const entrega = await claimWorkItem({ project: root, id: "UNIT-ALCANCE", owner: "dev-inicial", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "UNIT-ALCANCE", role: "developer", outcome: "COMPLETED",
    runId: "entrega-inicial", agentId: "dev-inicial", evidence: ["entrega que da algo que auditar"] });
  await releaseClaim({ project: root, id: "UNIT-ALCANCE", claimId: entrega.claim_id, owner: "dev-inicial" });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/**
 * ¿Le está permitido a este rol reclamar desde este estado?
 *
 * Un rechazo por permiso ("no puede reclamar ... desde ...") es lo que esta
 * prueba busca. Cualquier otro rechazo —una precondición de seguridad, una
 * dependencia sin cerrar— significa que el rol sí estaba admitido y se paró por
 * otra razón, que es una respuesta distinta y no un callejón sin salida.
 */
async function roleIsAdmitted(root, id, role) {
  try {
    const claim = await claimWorkItem({ project: root, id, owner: `owner-${role}`, role, ttlSeconds: 60 });
    await releaseClaim({ project: root, id, claimId: claim.claim_id, owner: `owner-${role}` });
    return true;
  } catch (error) {
    return !/no puede reclamar/.test(error.message);
  }
}

test("todo estado de una unit abierta admite al menos un rol que lo continúe", async (t) => {
  const data = await fixture("estados-unit"); t.after(data.cleanup);
  const abiertos = workItemConstants.statuses.filter((status) => status !== "DONE");
  assert.ok(abiertos.length >= 5, "la lista de estados salió vacía o incompleta");

  for (const status of abiertos) {
    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `ningún rol puede reclamar una unit en ${status}: el trabajo se queda ahí para siempre`);
  }
});

test("todo estado no terminal del ciclo de código deja la unit en un estado que alguien puede reclamar", async (t) => {
  const data = await fixture("estados-run"); t.after(data.cleanup);
  const terminales = new Set(["COMPLETED", "FAILED"]);

  for (const state of CODE_RUN_STATES) {
    // PENDING es el instante entre crear el run y abrir la primera ronda: no
    // gobierna todavía el estado de la unit.
    if (state === "PENDING") continue;
    const status = unitStatusForRunState(state, "READY");
    assert.ok(status, `el run en ${state} no dice en qué estado deja la unit`);
    if (terminales.has(state)) continue;

    const admitidos = [];
    for (const role of ROLE_IDS) {
      await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
      if (await roleIsAdmitted(data.root, "UNIT-ALCANCE", role)) admitidos.push(role);
    }
    assert.ok(admitidos.length, `un run en ${state} deja la unit en ${status}, y desde ahí no puede reclamarla nadie`);
  }
});

test("el estado en que escala el ciclo lo continúa el debugger, no quien acaba de agotar sus rondas", async (t) => {
  const data = await fixture("escalado"); t.after(data.cleanup);
  for (const state of ["ESCALATED", "DEBUGGING"]) {
    const status = unitStatusForRunState(state, "READY");
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "debugger"), true,
      `el debugger tiene que poder reclamar una unit con el run en ${state}`);
    await updateWorkItem(data.root, "UNIT-ALCANCE", { status });
    assert.equal(await roleIsAdmitted(data.root, "UNIT-ALCANCE", "developer"), false,
      `un run en ${state} agotó su presupuesto: reclamarlo como developer gastaría rondas sobre el mismo fallo`);
  }
});

/**
 * Alcanzabilidad hasta DONE: que alguien pueda reclamar no basta.
 *
 * #35, #36, #38, #40 y #41 dejaron units que algún rol podía reclamar y que, sin
 * embargo, no tenían ningún camino a DONE: el callejón aparecía al fallar
 * `close:prepare`. Aquí cada combinación se recorre ejecutando sólo lo que dice
 * `next`, como haría un agente sin memoria. El conductor pone lo que un agente
 * aporta —contenido, delegaciones, un runner aislado de prueba— y nada más: si
 * `next` manda un comando que falla, o no sabe qué hacer, la combinación falla
 * con su nombre.
 *
 * Estado tal como lo ven las reglas de `next` —unit, riesgo, run con su evento
 * terminal y su clase, claim— y el paso que propone, sin identificadores de
 * fichero. Dos combinaciones con la misma firma siguen el mismo camino desde ahí.
 */
async function firma(root, item, payload) {
  const run = await readCodeRun(root, UNIT).catch(() => null);
  return JSON.stringify([item.kind ?? null, item.risk, item.status, run?.state ?? null, run?.transitions?.at(-1)?.event ?? null,
    run?.escalation?.recovery?.class ?? null, payload.active?.claim?.role ?? null, payload.next.do,
    payload.next.command.replace(/\.Nilo\/\S+/g, "PATH")]);
}

/** Destino ya demostrado desde cada estado: ahorra repetir la certificación en cada combinación. */
const DEMOSTRADO = new Map();

/** Sigue `next` hasta DONE, una decisión del propietario o un callejón declarado. */
async function seguirNext(root, label, maxSteps = 40) {
  const trail = [];
  const firmas = [];
  const concluir = (outcome, extra = {}) => {
    if (outcome !== "NO-PATH-TO-DONE") for (const entry of firmas) DEMOSTRADO.set(entry, outcome);
    return { outcome, trail, ...extra };
  };
  for (let step = 0; step < maxSteps; step += 1) {
    const { item } = await getWorkItem(root, UNIT);
    if (item.status === "DONE") return concluir("DONE");
    const payload = await nextAction({ project: root });
    if (payload.blockers.some((entry) => entry.code === "NO-PATH-TO-DONE")) return concluir("NO-PATH-TO-DONE", { next: payload.next });
    if (payload.next.owner_decision) return concluir("OWNER-DECISION", { next: payload.next });
    // Aprovisionar el runner instala Docker de verdad: aquí es un desenlace, no un paso que se simule (T3).
    if (/^nilo tools:ensure /.test(payload.next.command)) return concluir("PROVISION", { next: payload.next });
    const current = await firma(root, item, payload);
    if (DEMOSTRADO.has(current)) return concluir(DEMOSTRADO.get(current), { via: current });
    firmas.push(current);
    trail.push(payload.next.command);
    try {
      await ejecutar(root, payload.next.command);
    } catch (error) {
      throw new Error(`${label}: \`${payload.next.command}\` falló tras [${trail.slice(0, -1).join(" → ")}]: ${error.message}`);
    }
  }
  throw new Error(`${label}: ${maxSteps} pasos sin llegar a DONE: ${trail.join(" → ")}`);
}

/**
 * Estado del run y evento terminal × clase de recuperación × claim (vivo,
 * vencido, ausente, de otro rol) × recibo × riesgo que exige recibo o no.
 * Cada combinación declara a dónde tiene que llegar siguiendo sólo a `next`.
 */
const COMBINACIONES = [
  ["code DEVELOPING sin claim", "DONE", async (root) => startCodeRun({ project: root, workItemId: UNIT })],
  ["code DEVELOPING con claim de developer vivo", "DONE", async (root) => { await startCodeRun({ project: root, workItemId: UNIT }); await reclamar(root, "developer"); }],
  ["code AUDITING con claim de developer vivo (anterior a H1)", "DONE", async (root) => { await entregar(root); await claimHeredado(root, "developer"); }],
  ["code AUDITING sin claim", "DONE", async (root) => { await entregar(root); await soltar(root); }],
  ["code AUDITING con claim de auditor vencido", "DONE", async (root) => { await entregar(root); await reclamar(root, "auditor"); await vencer(root); }],
  ["code DEVELOPING tras un FAIL con claim de auditor vivo", "DONE", async (root) => { await entregar(root); await auditar(root, { result: "FAIL" }); }],
  ["code COMPLETED/audit-pass con claim de auditor vivo y sin recibo", "DONE", async (root) => { await entregar(root); await auditar(root); }],
  ["code COMPLETED/audit-pass con claim de auditor vencido y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await vencer(root); }],
  ["code COMPLETED/audit-pass sin claim y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await soltar(root); }],
  ["code COMPLETED/audit-pass con claim de orchestrator y sin recibo (#40)", "DONE", async (root) => { await entregar(root); await auditar(root); await reclamar(root, "orchestrator"); }],
  ["code COMPLETED/audit-pass con recibo y claim de auditor vivo", "DONE", async (root) => { await entregar(root); await auditar(root); await certificar(root); }],
  ["code COMPLETED/audit-pass con recibo y sin claim", "DONE", async (root) => { await entregar(root); await auditar(root); await certificar(root); await soltar(root); }],
  ["code COMPLETED/audit-pass con el candidato cambiado después del PASS", "DONE", async (root) => {
    await entregar(root); await auditar(root); await soltar(root);
    const delivered = (await readCodeRun(root, UNIT)).rounds.at(-1).developer.diff.changed_paths[0];
    await writeFile(join(root, delivered), "export const valor = 'otro candidato';\n", "utf8");
  }],
  ["code ESCALATED/REPEATED_FAILURE con claim de auditor vivo", "DONE", escalarRepetido],
  ["code ESCALATED/REPEATED_FAILURE sin claim", "DONE", async (root) => { await escalarRepetido(root); await soltar(root); }],
  ["code DEBUGGING/REPEATED_FAILURE con claim de debugger vivo", "DONE", async (root) => {
    await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT }); }],
  ["code COMPLETED/debug-complete REPEATED_FAILURE sin claim y sin recibo (#41)", "DONE", completadoPorDebugger],
  ["code COMPLETED/debug-complete REPEATED_FAILURE con claim de orchestrator vencido (#41)", "DONE", async (root) => {
    await completadoPorDebugger(root); await reclamar(root, "orchestrator"); await vencer(root); }],
  ["code COMPLETED/debug-complete INFRASTRUCTURE sin claim y sin recibo", "DONE", completadoPorInfraestructura],
  // T3 (8.0.0): la configuración que falta la aprovisiona Nilo, no la decide el propietario.
  ["code ESCALATED/INFRASTRUCTURE sin claim", "PROVISION", async (root) => {
    await entregar(root); await auditar(root, { result: "PASS", stderr: "ECONNREFUSED: runner no disponible" }); await soltar(root); }],
  // F1 (8.0.0): repetir el ciclo o enmendar lo deciden orchestrator y planner; el flujo sigue solo.
  ["code FAILED por el debugger", "DONE", async (root) => {
    await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT });
    const claim = await claimVivo(root);
    await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
      delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  }],
  ["general medium sin claim: no exige recibo", "DONE", async () => {}, { kind: "general", risk: "medium" }],
  ["general high sin claim: exige recibo", "DONE", async () => {}, { kind: "general", risk: "high" }],
  ["general high en AWAITING_AUDIT con claim de developer vivo", "DONE", async (root) => {
    await reclamar(root, "developer");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role developer --outcome COMPLETED --agent-id ${ACTORS.developer}`);
  }, { kind: "general", risk: "high" }],
  // C3: el PASS del auditor por history:record dejaba la unit sin recibo posible
  // (NO-PATH-TO-DONE). Ahora se rechaza sin escribir y el ciclo sigue por audit:create.
  ["general high en AWAITING_AUDIT tras rechazar el PASS del auditor por history:record", "DONE", async (root) => {
    await reclamar(root, "developer");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role developer --outcome COMPLETED --agent-id ${ACTORS.developer}`);
    await reclamar(root, "auditor");
    await assert.rejects(ejecutar(root, `nilo history:record --id ${UNIT} --role auditor --outcome PASS --agent-id ${ACTORS.auditor}`),
      /^Error: HISTORY-AUDITOR-PASS-REQUIRES-RECEIPT: .*nilo audit:create/);
    assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_AUDIT", "el rechazo no escribe nada");
  }, { kind: "general", risk: "high" }],
  ["code AWAITING_AUDIT: el PASS del auditor por history:record también se rechaza", "DONE", async (root) => {
    await entregar(root); await reclamar(root, "auditor");
    await assert.rejects(ejecutar(root, `nilo history:record --id ${UNIT} --role auditor --outcome PASS --agent-id ${ACTORS.auditor}`),
      /HISTORY-AUDITOR-PASS-REQUIRES-RECEIPT: .*code:run:audit/);
  }],
  // #60: en una unit L5 mitigation-retest el PASS lleva a AWAITING_SECURITY_RETEST,
  // no al orquestador, y el retest se registra después del PASS. La firma
  // pendiente del PASS tiene que sobrevivir a los dos.
  ["l5 mitigation-retest AWAITING_SECURITY_RETEST con claim de auditor vivo y sin recibo (#60)", "DONE",
    async (root) => { await entregar(root); await auditar(root); }, RETEST_L5],
  ["l5 mitigation-retest AWAITING_SECURITY_RETEST sin claim y sin recibo (#60)", "DONE",
    async (root) => { await entregar(root); await auditar(root); await soltar(root); }, RETEST_L5],
  ["l5 mitigation-retest con el retest en curso y sin recibo", "DONE",
    async (root) => { await entregar(root); await auditar(root); await reclamar(root, "security-adversary"); }, RETEST_L5],
  ["l5 mitigation-retest AWAITING_ORCHESTRATOR con el retest registrado y sin recibo (#60)", "DONE", async (root) => {
    await entregar(root); await auditar(root); await reclamar(root, "security-adversary");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role security-adversary --outcome COMPLETED --agent-id ${ACTORS["security-adversary"]}`);
    await soltar(root);
  }, RETEST_L5],
  ["l5 mitigation-retest AWAITING_SECURITY_RETEST con recibo y sin claim", "DONE",
    async (root) => { await entregar(root); await auditar(root); await certificar(root); await soltar(root); }, RETEST_L5],
  // #62: el descubrimiento no entrega candidato, así que no hay auditoría que esperar.
  ["l5 discovery general sólo con security-adversary: se cierra sin recibo (#62)", "DONE", async () => {}, DISCOVERY_L5],
  // El estado del issue, escrito por la regla anterior: AWAITING_AUDIT sin candidato.
  ["l5 discovery general atascada en AWAITING_AUDIT sin candidato (#62)", "DONE", async (root) => {
    await reclamar(root, "security-adversary");
    await ejecutar(root, `nilo history:record --id ${UNIT} --role security-adversary --outcome COMPLETED --agent-id ${ACTORS["security-adversary"]}`);
    await soltar(root);
    await updateWorkItem(root, UNIT, { status: "AWAITING_AUDIT" });
  }, DISCOVERY_L5],
];

// En orden: la primera combinación recorre el ciclo entero y deja demostrados
// los estados por los que pasa; las siguientes heredan su destino al alcanzar
// uno de ellos.
test("siguiendo sólo a next, toda combinación llega a DONE o a una decisión del propietario", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hasta-done-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  let index = 0;
  for (const [label, expected, build, options] of COMBINACIONES) {
    await t.test(label, async () => {
      const root = await proyecto(parent, `combinacion-${index += 1}`, options);
      await build(root);
      const result = await seguirNext(root, label);
      assert.equal(result.outcome, expected,
        `${label}: terminó en ${result.outcome}${result.next ? ` (${result.next.command})` : ""} tras [${result.trail.join(" → ")}]`);
    });
  }
});

test("mientras el security-adversary hace el retest, ningún otro claim salta la unit al cierre", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-retest-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "retest", RETEST_L5);
  await entregar(root); await auditar(root); await reclamar(root, "security-adversary");
  // El run ya está COMPLETED: si el claim del retest borra la fase, reconciliar
  // la unit con el run la manda a AWAITING_ORCHESTRATOR sin retest.
  for (const role of ["orchestrator", "auditor", "developer"]) {
    await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: `otro-${role}`, role, ttlSeconds: 60 }));
    assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_SECURITY_RETEST", `un claim de ${role} rechazado movió la unit`);
  }
  await ejecutar(root, `nilo history:record --id ${UNIT} --role security-adversary --outcome COMPLETED --agent-id ${ACTORS["security-adversary"]}`);
  assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_ORCHESTRATOR");
});

test("un estado que ninguna regla reconoce publica NO-PATH-TO-DONE con el feedback listo, nunca un comando que falla", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-sin-camino-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "sin-camino");
  await startCodeRun({ project: root, workItemId: UNIT });
  // PENDING es el instante entre crear el run y abrir su primera ronda: nunca se persiste.
  const path = join(harnessPaths(root).codeRuns, `${UNIT}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...run, state: "PENDING" }), "utf8");

  const payload = await nextAction({ project: root });
  const blocker = payload.blockers.find((entry) => entry.code === "NO-PATH-TO-DONE");
  assert.ok(blocker, JSON.stringify(payload.next));
  assert.equal(blocker.unit_id, UNIT);
  assert.equal(blocker.state.run_state, "PENDING");
  assert.equal(payload.next.command, blocker.command);
  const { name, flags } = parsear(payload.next.command);
  assert.equal(name, "harness:feedback");
  // El paso abre el issue tal cual lo emite next; gh y git simulados responden como el tracker.
  const tracker = async (executable, args) => executable === "git" ? { ok: true, stdout: "https://github.com/acme/consumer.git" }
    : args[1] === "create" ? { ok: true, stdout: "https://github.com/reinnillo-labs/HARNESS/issues/9" } : { ok: true, stdout: "" };
  const sent = await sendFeedback({ project: root, title: flags.title, detail: flags.detail, kind: flags.kind, unit: flags.unit, runner: tracker });
  assert.match(sent.id, /^FB-/);
  assert.equal(sent.status, "PUBLISHED");
  assert.match(flags.detail, /run_state=PENDING/);
});
