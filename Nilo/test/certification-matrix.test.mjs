import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { auditRound, openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { createAuditReceipt } from "#governance/audit";
import { createFinding, resolveFinding } from "#governance/findings";
import { buildQualityPlan } from "#quality/quality";
import { approveQualityExecution } from "#execution/execution";
import { executeQualityPlan } from "#quality/quality-executor";
import { prepareClose } from "#governance/close";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { ACTORS, BASES, DIAGNOSIS, DISCOVERY_L5, PASS_CHECK, RETEST_L5, UNIT, auditar, certificar, claimVivo, commitearSiHaceFalta, completadoPorDebugger, ejecuta,
  completadoPorInfraestructura, delegar, ejecutar, entregar, escalarRepetido, parsear, proyecto, reclamar, runnerDePrueba, soltar,
  vencer } from "./support/code-cycle.mjs";

/**
 * Matriz del estado de certificación (5.18.0, C2).
 *
 * "¿Hay candidato, quién puede certificarlo y cuál es el paso siguiente?" se
 * respondía en `claim`, `audit:create`, `close:prepare` y `next`, cada uno con su
 * regla. Cada issue del área corrigió uno y el siguiente apareció en otro. Aquí,
 * en cada estado, los cuatro se preguntan por la API pública y tienen que decir
 * lo mismo:
 *
 *   - `claim --role auditor` y `audit:create` admiten a los mismos agentes;
 *   - el auditor que nombra `next` es uno de ellos;
 *   - `close:prepare` exige el recibo cuando `next` manda certificar, y no lo
 *     exige cuando `next` manda cerrar sin él.
 *
 * Cada fila declara además el resultado esperado, para que un cambio que haga
 * coincidir a los cuatro en la respuesta equivocada también falle.
 */

/** Agentes que se prueban como auditor en cada estado: autores, auditores y el debugger. */
const AGENTES = ["dev-a", "dev-b", "dbg-a", "aud-a", "aud-b"];
const salvo = (...autores) => AGENTES.filter((agente) => !autores.includes(agente));

const claimPath = (root) => join(harnessPaths(root).claims, `${UNIT}.json`);

/** Ejecuta la sonda con otro claim (o ninguno) y deja el del estado como estaba. */
async function conClaim(root, reemplazo, sonda) {
  const original = await readFile(claimPath(root), "utf8").catch(() => null);
  await rm(claimPath(root), { force: true });
  if (reemplazo) await writeFile(claimPath(root), JSON.stringify(reemplazo), "utf8");
  try {
    return await sonda();
  } finally {
    await rm(claimPath(root), { force: true });
    if (original !== null) await writeFile(claimPath(root), original, "utf8");
  }
}

function claimVivoDe(owner, role) {
  const at = new Date();
  return { schema_version: "1.2.0", claim_id: `sonda-${role}-${owner}`, work_item_id: UNIT, owner, role, write_set: ["src/**"],
    previous_status: "READY", acquired_at: at.toISOString(), heartbeat_at: at.toISOString(),
    expires_at: new Date(at.getTime() + 900_000).toISOString(), generation: 1 };
}

/** ¿Admite `claim` a este agente como auditor? */
async function claimAdmite(root, owner) {
  return conClaim(root, null, async () => {
    try {
      const claim = await claimWorkItem({ project: root, id: UNIT, owner, role: "auditor", ttlSeconds: 60 });
      await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner });
      return true;
    } catch (error) {
      if (/no puede reclamar|requiere rol/.test(error.message)) return false;
      throw error;
    }
  });
}

/**
 * ¿Admite `audit:create` a este agente, con su claim de auditor vivo? El plan
 * no existe a propósito: llegar a pedirlo es haber pasado la ventana, el
 * candidato y la independencia, que es lo que se compara. Con el run abierto,
 * `audit:create` admite al agente y lo manda a `code:run:audit`, que registra
 * el veredicto (#68): esa respuesta también llega tras las tres.
 */
async function auditCreateAdmite(root, owner) {
  return conClaim(root, claimVivoDe(owner, "auditor"), async () => {
    try {
      await createAuditReceipt({ project: root, id: UNIT, auditorAgent: owner, verdict: "PASS", runId: "sonda",
        qualityPlan: ".Nilo/runtime/quality/plans/no-existe.json" });
    } catch (error) {
      if (/No existe quality plan/.test(error.message)) return true;
      if (/^RUN-OWNS-UNIT-TRANSITION: .*code:run:audit/.test(error.message)) return true;
      if (/no espera auditoria|independiente|No existe ejecución candidata/.test(error.message)) return false;
      throw error;
    }
    throw new Error(`audit:create emitió un recibo en la sonda de ${owner}`);
  });
}

/** ¿Exige `close:prepare` el recibo? `null` fuera de AWAITING_ORCHESTRATOR, donde no se puede preparar. */
async function cierreExigeRecibo(root) {
  if ((await getWorkItem(root, UNIT)).item.status !== "AWAITING_ORCHESTRATOR") return null;
  const claim = claimVivoDe(ACTORS.orchestrator, "orchestrator");
  return conClaim(root, claim, async () => {
    try {
      await prepareClose({ project: root, id: UNIT, claimId: claim.claim_id, owner: claim.owner });
      return false;
    } catch (error) {
      if (/^CLOSE-AUDIT-RECEIPT-REQUIRED/.test(error.message)) {
        assert.match(error.message, /Siguiente paso: /, "el rechazo nombra el paso que consigue el recibo (#52)");
        return true;
      }
      throw error;
    }
  });
}

/** Lo que `next` manda y, si nombra a un auditor concreto, cuál. */
async function pasoDeNext(root) {
  const { next } = await nextAction({ project: root });
  const { name, flags } = parsear(next.command);
  // Sin su delegación, el auditor que next nombra llega como `--agent-id` de delegation:add (#61).
  const named = name === "claim" ? flags.owner : name === "delegation:add" ? flags["agent-id"] : null;
  const auditor = name === "audit:create" ? flags["auditor-agent"]
    : flags.role === "auditor" && named && !["OWNER", "ID"].includes(named) ? named : null;
  return { command: next.command, name, flags, auditor };
}

async function segundaEntrega(root) {
  await reclamar(root, "developer", "dev-b");
  await ejecutar(root, `nilo code:run:develop --id ${UNIT}`);
}

async function depuracionAbierta(root) {
  await escalarRepetido(root);
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  return claimVivo(root);
}

const FILAS = [
  { nombre: "#43 entrega del code-run sin evento developer en el historial", certifican: salvo("dev-a"), next: /^nilo delegation:add .*--role auditor /,
    construir: async (root) => {
      await entregar(root); await soltar(root);
      const path = join(harnessPaths(root).workHistoryEvents, `${UNIT}.json`);
      const history = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...history, events: history.events.filter((event) => event.role !== "developer") }), "utf8");
    } },
  { nombre: "#46 entrega general high registrada en el historial", certifican: salvo("dev-a"), next: /^nilo delegation:add .*--role auditor /,
    opciones: { kind: "general", risk: "high" },
    construir: async (root) => {
      await reclamar(root, "developer");
      await ejecutar(root, `nilo history:record --id ${UNIT} --role developer --outcome COMPLETED --agent-id ${ACTORS.developer}`);
      await soltar(root);
    } },
  { nombre: "#40 PASS con el claim del auditor vivo", certifican: ["aud-a"], next: /^nilo audit:create .*--auditor-agent aud-a/, recibo: true,
    construir: async (root) => { await entregar(root); await auditar(root); } },
  { nombre: "#40 PASS con el claim del auditor vencido", certifican: ["aud-a"], next: /^nilo claim .*--owner aud-a --role auditor/, recibo: true,
    construir: async (root) => { await entregar(root); await auditar(root); await vencer(root); } },
  { nombre: "#52 PASS sin recibo con el claim del orchestrator", certifican: ["aud-a"], next: /^nilo release /, recibo: true,
    construir: async (root) => { await entregar(root); await auditar(root); await reclamar(root, "orchestrator"); } },
  { nombre: "#35 debug-complete INFRASTRUCTURE con un auditor independiente reclamado", certifican: salvo("dev-a"),
    next: /^nilo audit:create .*--auditor-agent aud-b/, recibo: true,
    construir: async (root) => { await completadoPorInfraestructura(root); await reclamar(root, "auditor", "aud-b"); } },
  { nombre: "#36 debug-complete INFRASTRUCTURE sin claim", certifican: salvo("dev-a"), next: /^nilo claim .*--role auditor/, recibo: true,
    construir: completadoPorInfraestructura },
  { nombre: "#38 REPEATED_FAILURE: el debugger no puede cerrar con COMPLETED", certifican: [], next: /^nilo code:run:debug /,
    construir: async (root) => {
      const claim = await depuracionAbierta(root);
      await assert.rejects(recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
        delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "COMPLETED" }),
      /CODE-DEBUG-COMPLETED-UNCERTIFIABLE/);
    } },
  { nombre: "#41 debug-complete REPEATED_FAILURE persistido antes del arreglo", certifican: [], next: /^nilo claim .*--role orchestrator/,
    recibo: true, construir: completadoPorDebugger },
  { nombre: "PASS con recibo emitido", certifican: [], next: /^nilo release /, recibo: true,
    construir: async (root) => { await entregar(root); await auditar(root); await certificar(root); } },
  { nombre: "PASS con el candidato cambiado después", certifican: [], next: /^nilo code:run:start /, recibo: true,
    construir: async (root) => {
      await entregar(root); await auditar(root); await soltar(root);
      const delivered = (await readCodeRun(root, UNIT)).rounds.at(-1).developer.diff.changed_paths[0];
      await writeFile(join(root, delivered), "export const valor = 'otro candidato';\n", "utf8");
    } },
  { nombre: "carril unit-policy: code:run:audit certifica el PASS en el mismo comando", certifican: [],
    next: /^nilo claim .*--role orchestrator/, recibo: true,
    construir: async (root) => {
      await entregar(root); commitearSiHaceFalta(root);
      await reclamar(root, "auditor");
      const claim = await claimVivo(root);
      const run = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
        delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
      assert.equal(run.rounds.at(-1).audit.certification?.status, "CERTIFIED", JSON.stringify(run.rounds.at(-1).audit.certification));
    } },
  // #60: el PASS de una unit L5 mitigation-retest lleva a AWAITING_SECURITY_RETEST
  // y el retest se registra después; ninguno de los dos cierra la firma pendiente.
  { nombre: "#60 l5 mitigation-retest: PASS en AWAITING_SECURITY_RETEST con el claim del auditor vivo", certifican: ["aud-a"],
    next: /^nilo audit:create .*--auditor-agent aud-a/, opciones: RETEST_L5,
    construir: async (root) => { await entregar(root); await auditar(root); } },
  { nombre: "#60 l5 mitigation-retest: PASS con el retest registrado y sin recibo", certifican: ["aud-a"],
    next: /^nilo claim .*--owner aud-a --role auditor/, recibo: true, opciones: RETEST_L5,
    construir: async (root) => {
      await entregar(root); await auditar(root); await reclamar(root, "security-adversary");
      await ejecutar(root, `nilo history:record --id ${UNIT} --role security-adversary --outcome COMPLETED --agent-id ${ACTORS["security-adversary"]}`);
      await soltar(root);
    } },
  { nombre: "l5 mitigation-retest, carril unit-policy: code:run:audit certifica el PASS antes del retest", certifican: [],
    next: /^nilo delegation:add .*--role security-adversary /, opciones: RETEST_L5,
    construir: async (root) => {
      await entregar(root); commitearSiHaceFalta(root);
      await reclamar(root, "auditor");
      const claim = await claimVivo(root);
      const run = await auditRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
        delegationId: await delegar(root, claim.owner, "auditor"), checkResults: [PASS_CHECK], runner: runnerDePrueba() });
      assert.equal(run.rounds.at(-1).audit.certification?.status, "CERTIFIED", JSON.stringify(run.rounds.at(-1).audit.certification));
    } },
  // #62: el descubrimiento L5 no entrega candidato; su COMPLETED lleva al orchestrator, no a auditoría.
  { nombre: "#62 l5 discovery general sólo con security-adversary: se cierra sin recibo", certifican: [],
    next: /^nilo claim .*--role orchestrator/, recibo: false, opciones: DISCOVERY_L5,
    construir: async (root) => {
      await reclamar(root, "security-adversary");
      await ejecutar(root, `nilo history:record --id ${UNIT} --role security-adversary --outcome COMPLETED --agent-id ${ACTORS["security-adversary"]}`);
      assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_ORCHESTRATOR");
      await soltar(root);
    } },
  { nombre: "architect sin candidato: se cierra sin recibo", certifican: [], next: /^nilo claim .*--role orchestrator/, recibo: false,
    opciones: { kind: "general", risk: "high" },
    construir: async (root) => {
      await reclamar(root, "architect", "arq-a");
      await ejecutar(root, `nilo history:record --id ${UNIT} --role architect --outcome COMPLETED --agent-id arq-a`);
      await soltar(root);
    } },
  // Sin issue: el developer de la ronda 1 no es independiente de la ronda 2,
  // aunque el historial nombre como último developer a otro.
  { nombre: "dos developers: el de la ronda 1 no certifica la ronda 2", certifican: salvo("dev-a", "dev-b"),
    next: /^nilo claim .*--role auditor/,
    construir: async (root) => { await entregar(root); await auditar(root, { result: "FAIL" }); await segundaEntrega(root); await soltar(root); } },
  // Sin issue: una vuelta del debugger que reabre la auditoría es parte del candidato.
  { nombre: "ronda del debugger sin diff que reabre la auditoría", certifican: salvo("dev-a", "dbg-a"), next: /^nilo claim .*--role auditor/,
    construir: async (root) => {
      const claim = await depuracionAbierta(root);
      await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
        delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "AUDITING" });
      await soltar(root);
    } },
];

test("un PASS de code-run sin entrega certifica un candidato vacío acreditado (#83)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-empty-candidate-"));
  const root = await proyecto(parent, "empty-candidate", { risk: "high" });
  t.after(() => rm(parent, { recursive: true, force: true }));

  await startCodeRun({ project: root, workItemId: UNIT });
  const developer = await reclamar(root, "developer");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: developer.owner, claimId: developer.claim_id,
    delegationId: await delegar(root, developer.owner, "developer"), response: {
      summary: "La corrección ya está presente y la aceptación la cubre sin cambios nuevos.", files_changed: [], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }],
    } });
  const auditor = await reclamar(root, "auditor");
  const passed = await auditRound({ project: root, id: UNIT, agentId: auditor.owner, claimId: auditor.claim_id,
    delegationId: await delegar(root, auditor.owner, "auditor"), checkResults: [PASS_CHECK], runCommand: ejecuta() });
  assert.equal(passed.rounds.at(-1).audit.certification.status, "PENDING");

  const built = await buildQualityPlan({ project: root, id: UNIT, base: BASES.get(root) });
  const { plan } = built;
  assert.equal(plan.status, "READY");
  assert.equal(plan.candidate_mode, "verified-empty-code-run");
  assert.deepEqual(plan.changed_files, []);
  assert.ok(plan.required.some((validation) => validation.category === "integration"), "el riesgo high conserva integration");
  const planPath = built.path.slice(root.length + 1).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: auditor.owner });
  const qualityRun = await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId: "empty-candidate-run",
    executionApproval: approval.path, executionRunner: runnerDePrueba(), claimId: auditor.claim_id, owner: auditor.owner });
  assert.equal(qualityRun.ok, true);
  const receipt = await createAuditReceipt({ project: root, id: UNIT, auditorAgent: auditor.owner, verdict: "PASS",
    runId: "empty-candidate-run", qualityPlan: planPath });
  assert.equal(receipt.receipt.body.verdict, "PASS");
});

test("claim, audit:create, close:prepare y next responden lo mismo en cada estado de certificación", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-certificacion-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  let index = 0;
  for (const fila of FILAS) {
    await t.test(fila.nombre, async () => {
      const root = await proyecto(parent, `fila-${index += 1}`, fila.opciones);
      await fila.construir(root);

      const porClaim = [];
      const porAudit = [];
      for (const agente of AGENTES) {
        if (await claimAdmite(root, agente)) porClaim.push(agente);
        if (await auditCreateAdmite(root, agente)) porAudit.push(agente);
      }
      assert.deepEqual(porClaim, porAudit, "claim y audit:create admiten a agentes distintos como auditor");
      assert.deepEqual(porClaim, fila.certifican);

      const paso = await pasoDeNext(root);
      assert.match(paso.command, fila.next);
      if (paso.auditor) assert.ok(porClaim.includes(paso.auditor), `next manda certificar a ${paso.auditor}, que no puede hacerlo`);
      if (["claim", "delegation:add"].includes(paso.name) && paso.flags.role === "auditor") {
        assert.ok(porClaim.length, "next manda reclamar como auditor y nadie puede");
      }

      const recibo = await cierreExigeRecibo(root);
      assert.equal(recibo, fila.recibo ?? null);
      if (recibo !== null && (paso.auditor || paso.name === "audit:create")) assert.equal(recibo, true, "next manda certificar y close no lo exige");
      if (paso.name === "close:prepare" && !paso.flags["audit-receipt"]) assert.equal(recibo, false, "next manda cerrar sin recibo y close lo exige");
    });
  }
});

test("un PASS pendiente permite al auditor resolver el finding sin otra entrega", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-finding-pending-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "pending");
  await entregar(root);
  commitearSiHaceFalta(root);
  const evidenceDir = join(root, ".Nilo", "runtime", "evidence");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(join(evidenceDir, "failure.txt"), "reproducción del fallo\n");
  await createFinding({ project: root, id: UNIT, findingId: "DIRECT-001", classification: "DIRECT-CANDIDATE",
    summary: "El helper todavía devuelve una ruta incorrecta", causality: "La entrega original no normaliza la ruta",
    paths: ["src/base.mjs"], evidence: [".Nilo/runtime/evidence/failure.txt"] });
  await auditar(root, { result: "FAIL" });
  await entregar(root);
  commitearSiHaceFalta(root);
  const passed = await auditar(root);
  assert.equal(passed.state, "COMPLETED");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_ORCHESTRATOR");
  assert.match((await nextAction({ project: root })).next.command, /^nilo quality:(?:plan|run) /);
  const claim = await claimVivo(root);
  const plan = await buildQualityPlan({ project: root, id: UNIT, base: BASES.get(root) });
  const planPath = plan.path.slice(root.length + 1).replaceAll("\\", "/");
  assert.match((await nextAction({ project: root })).next.command, /^nilo quality:run /);
  const approval = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
    allowUnrestrictedNetwork: true, apply: true, claimId: claim.claim_id, owner: claim.owner });
  const retest = await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId: "finding-retest",
    executionApproval: approval.path, executionRunner: runnerDePrueba(), claimId: claim.claim_id, owner: claim.owner });
  assert.match((await nextAction({ project: root })).next.command, /^nilo finding:resolve /);
  await writeFile(join(evidenceDir, "resolution.txt"), "resultado del retest\n");
  await assert.rejects(resolveFinding({ project: root, id: UNIT, findingId: "DIRECT-001", claimId: claim.claim_id,
    owner: "dev-a", qualityPlan: planPath, qualityRun: retest.path,
    evidence: [".Nilo/runtime/evidence/resolution.txt"] }), /CERTIFICATION-AUDITOR-NOT-INDEPENDENT/);
  await assert.rejects(resolveFinding({ project: root, id: UNIT, findingId: "DIRECT-001", claimId: "claim-ajeno",
    owner: claim.owner, qualityPlan: planPath, qualityRun: retest.path,
    evidence: [".Nilo/runtime/evidence/resolution.txt"] }), /propietario del claim activo/);
  const resolved = await resolveFinding({ project: root, id: UNIT, findingId: "DIRECT-001", claimId: claim.claim_id,
    owner: claim.owner, qualityPlan: planPath, qualityRun: retest.path,
    evidence: [".Nilo/runtime/evidence/resolution.txt"] });
  assert.equal(resolved.finding.lifecycle.status, "RESOLVED");
  assert.match((await nextAction({ project: root })).next.command, /^nilo audit:create /);
  await assert.rejects(resolveFinding({ project: root, id: UNIT, findingId: "DIRECT-001", claimId: claim.claim_id,
    owner: claim.owner, qualityPlan: planPath, qualityRun: retest.path,
    evidence: [".Nilo/runtime/evidence/resolution.txt"] }), /OPEN -> RESOLVED/);
  const receipt = await createAuditReceipt({ project: root, id: UNIT, auditorAgent: claim.owner, verdict: "PASS",
    runId: "finding-retest", qualityPlan: planPath });
  assert.equal(receipt.receipt.body.verdict, "PASS");
});
