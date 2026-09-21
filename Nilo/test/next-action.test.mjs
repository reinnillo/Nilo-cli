import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { claimWorkItem } from "#work/claims";
import { updateWorkItem } from "#work/work-items";
import { askOwnerDecision } from "#work/owner-decision";
import { approveExecutionProposal, createExecutionProposal } from "#execution/execution";
import { resolveProject } from "#core/paths";
import { contextVerdict, nextAction, writeVerdict } from "#work/next";
import { qualityDoctor } from "#quality/quality-doctor";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CODE_UNIT = Object.freeze({
  id: "UNIT-NEXT", title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --version" },
});

async function fixture(name, { risk = "medium", code = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Next" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-NEXT", goal: "Trabajar una unidad real",
    risk, readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"],
    ...(code ? { kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" } : {}) });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("next nombra la unit reclamada, su claim y el comando exacto siguiente", async (t) => {
  const data = await fixture("reclamada"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 300 });
  const report = await nextAction({ project: data.root });
  assert.equal(report.active.unit_id, "UNIT-NEXT");
  assert.equal(report.active.claim.claim_id, claim.claim_id);
  assert.equal(report.active.claim.expired, false);
  assert.ok(report.active.claim.expires_in_seconds > 0);
  assert.match(report.next.command, /^nilo /);
  assert.match(report.next.command, /UNIT-NEXT/);
  assert.ok(report.next.why);
});

test("next omite una unit dependiente mientras su prerequisito está BLOCKED", async (t) => {
  const data = await fixture("dependencia-bloqueada"); t.after(data.cleanup);
  await updateWorkItem(data.root, "UNIT-NEXT", { status: "BLOCKED" });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DEPENDIENTE", goal: "Esperar el prerequisito bloqueado",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"], dependsOn: ["UNIT-NEXT"] });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-LIBRE", goal: "Trabajo independiente viable",
    risk: "medium", readSet: ["lib/**"], writeSet: ["lib/**"], acceptance: ["ok"], tests: ["node --version"] });
  const report = await nextAction({ project: data.root });
  assert.equal(report.active.unit_id, "UNIT-LIBRE");
  assert.deepEqual(report.blocked_dependencies, { "UNIT-DEPENDIENTE": ["UNIT-NEXT"] });
});

// El payload se reinyecta en cada turno: su tamaño es parte del contrato. Si
// crece sin control deja de ser barato reanclar al agente y vuelve el problema.
test("el payload cabe en un turno", async (t) => {
  const data = await fixture("tamano"); t.after(data.cleanup);
  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 300 });
  const bytes = Buffer.byteLength(JSON.stringify(await nextAction({ project: data.root })));
  assert.ok(bytes < 4096, `next devolvió ${bytes} bytes`);
});

// El bloqueo de aislamiento se anuncia antes de trabajar, no al certificar.
test("next anuncia el bloqueo de aislamiento de una unit de riesgo alto", async (t) => {
  const data = await fixture("aislamiento", { risk: "high" }); t.after(data.cleanup);
  const report = await nextAction({ project: data.root });
  assert.equal(report.isolation_verified, false);
  const blocker = report.blockers.find((entry) => entry.code === "EXECUTION-ISOLATION-REQUIRED");
  assert.match(blocker.detail, /EXTERNAL-AUTHORITY-REQUIRED/);
  assert.match(blocker.command, /quality:runner:configure/);
});

// `code:run:audit` exige el runner aislado a toda unit de código, sea cual sea su
// riesgo: avisar sólo a las de riesgo alto dejaba el fallo para después del trabajo.
test("next anuncia el bloqueo de aislamiento de una unit de código de riesgo medio", async (t) => {
  const data = await fixture("aislamiento-codigo", { risk: "medium", code: true }); t.after(data.cleanup);
  const report = await nextAction({ project: data.root });
  assert.equal(report.isolation_verified, false);
  const blocker = report.blockers.find((entry) => entry.code === "EXECUTION-ISOLATION-REQUIRED");
  assert.ok(blocker, "una unit kind=code medium sin runner debe bloquear");
  assert.equal(blocker.owner_decision, true);
  assert.match(blocker.command, /quality:runner:configure/);
});

test("quality:doctor lista la decisión de aislamiento de una unit de código de riesgo medio", async (t) => {
  const data = await fixture("doctor-codigo", { risk: "medium", code: true }); t.after(data.cleanup);
  const report = await qualityDoctor(data.root);
  assert.equal(report.isolation_verified, false);
  assert.match(report.warnings.join(" | "), /EXECUTION-ISOLATION-REQUIRED/);
  const decision = report.owner_decisions.find((entry) => entry.code === "EXECUTION-ISOLATION-REQUIRED");
  assert.deepEqual(decision.unit_ids, ["UNIT-NEXT"]);
});

test("next no bloquea por aislamiento una unit general de riesgo medio", async (t) => {
  const data = await fixture("sin-aislamiento", { risk: "medium" }); t.after(data.cleanup);
  const report = await nextAction({ project: data.root });
  assert.equal(report.blockers.find((entry) => entry.code === "EXECUTION-ISOLATION-REQUIRED"), undefined);
});

// Un claim vencido deja de existir para el harness: no se renueva, se vuelve a
// reclamar. Mandar un heartbeat ahí sería un comando que falla.
test("un claim vencido manda reclamar de nuevo, no renovar", async (t) => {
  const data = await fixture("vencido"); t.after(data.cleanup);
  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 60 });
  const path = join(data.root, ".Nilo", "runtime", "claims", "UNIT-NEXT.json");
  const { readFile, writeFile } = await import("node:fs/promises");
  const claim = JSON.parse(await readFile(path, "utf8"));
  claim.expires_at = new Date(Date.now() - 1_000).toISOString();
  await writeFile(path, JSON.stringify(claim), "utf8");
  const report = await nextAction({ project: data.root });
  assert.equal(report.active.claim, null);
  assert.doesNotMatch(report.next.command, /heartbeat/);
});

// El heartbeat sí es el paso correcto mientras el claim vive pero se agota.
test("un claim por vencer manda renovarlo con su identidad real", async (t) => {
  const data = await fixture("por-vencer"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 60 });
  const report = await nextAction({ project: data.root });
  assert.match(report.next.command, /^nilo heartbeat /);
  // El comando llega listo para ejecutar, no con marcadores que el agente
  // tendría que resolver desde un contexto que quizá ya perdió.
  assert.match(report.next.command, new RegExp(`--claim-id ${claim.claim_id} --owner dev`));
});

// El write_set se verificaba al ejecutar y al cerrar, o sea después de escribir.
// Consultarlo en el momento del edit es lo que evita el trabajo perdido.
test("next responde el veredicto de write_set para una ruta concreta", async (t) => {
  const data = await fixture("write-set"); t.after(data.cleanup);
  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 300 });

  const dentro = await nextAction({ project: data.root, writePath: "src/app.mjs" });
  assert.equal(dentro.write.decision, "allow");
  assert.equal(dentro.write.path, "src/app.mjs");

  const fuera = await nextAction({ project: data.root, writePath: "otro/app.mjs" });
  assert.equal(fuera.write.decision, "ask");
  assert.match(fuera.write.reason, /fuera del write_set de UNIT-NEXT/);

  // Sin --write-path el payload no crece: se reinyecta en cada turno.
  assert.equal((await nextAction({ project: data.root })).write, undefined);
});

test("el veredicto de escritura nunca deniega y protege el estado del harness", () => {
  const active = { unit_id: "U", claim: { claim_id: "c" }, write_set: ["src/**"] };
  // Gobernar .Nilo con el write_set de una unit dejaría al propietario sin poder
  // registrar nada del propio flujo.
  assert.equal(writeVerdict(active, ".Nilo/runtime/claims/U.json").decision, "allow");
  assert.equal(writeVerdict(active, ".claude/settings.json").decision, "allow");

  // Ampliar el alcance es decisión del propietario: se pregunta, no se deniega.
  for (const caso of [
    writeVerdict(active, "docs/otro.md"),
    writeVerdict({ unit_id: "U", claim: null, write_set: ["src/**"] }, "src/app.mjs"),
    writeVerdict({ unit_id: "U", claim: { claim_id: "c" }, write_set: [] }, "src/app.mjs"),
    writeVerdict(active, null),
  ]) {
    assert.equal(caso.decision, "ask");
    assert.ok(caso.reason);
  }
  assert.equal([...new Set(["allow", "ask"])].includes(writeVerdict(active, "src/a.mjs").decision), true);
});

// El propietario no quiere llegar nunca a la compactación: el relevo se prepara
// al 30% y ocurre al 50%.
test("el veredicto de contexto ordena relevar antes de compactar", () => {
  assert.equal(contextVerdict({ contextTokens: 10, contextLimit: 100 }).action, "CONTINUE");
  assert.equal(contextVerdict({ contextTokens: 35, contextLimit: 100 }).action, "PREPARE-HANDOFF");
  const relevo = contextVerdict({ contextTokens: 60, contextLimit: 100 });
  assert.equal(relevo.action, "HAND-OFF-NOW");
  assert.match(relevo.advice, /HANDOFF\.md/);
  // Sin medición no se inventa un porcentaje.
  assert.equal(contextVerdict({}).measured, false);
  assert.equal(contextVerdict({}).estimated_pct, undefined);
});


// El TTL de un claim mide cuánto lleva alguien trabajando sin dar señales. Una
// unit parada en un gate humano no está en esa situación: no hay nada que el
// agente pueda hacer y el reloj corría igual, de modo que tardar en decidir
// invalidaba una propuesta de cierre ya preparada.
test("la espera del propietario no gasta el TTL del claim del orquestador", async (t) => {
  const data = await fixture("espera-del-propietario"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-ESPERA", goal: "Unit que espera una decision del propietario",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await updateWorkItem(data.root, "UNIT-ESPERA", { status: "AWAITING_ORCHESTRATOR" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-ESPERA", owner: "owner", role: "orchestrator", ttlSeconds: 60 });

  // Sin pedirlo, el arnés no renueva nada por su cuenta.
  const quieto = await nextAction({ project: data.root });
  assert.equal(quieto.active.claim.renewed_while_waiting_for_owner, undefined);
  assert.ok(quieto.active.claim.expires_in_seconds <= 60);

  // El hook del proveedor lo pide en cada turno del propietario: es la señal de
  // que la sesión sigue viva.
  const renovado = await nextAction({ project: data.root, renewClaim: true });
  assert.equal(renovado.active.claim.renewed_while_waiting_for_owner, true);
  assert.ok(renovado.active.claim.expires_in_seconds > 60, "el claim se extendió mientras se espera la decisión");
  assert.equal(renovado.active.claim.claim_id, claim.claim_id, "se renueva el mismo claim, no se toma otro");
});

// Renovar sólo cubre la espera del propietario. Un claim de trabajo que se
// agota es información: alguien lo tomó y no dio señales.
test("un claim de trabajo no se renueva aunque se pida", async (t) => {
  const data = await fixture("espera-de-trabajo"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-TRABAJO", goal: "Unit en curso que nadie ha terminado",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await claimWorkItem({ project: data.root, id: "UNIT-TRABAJO", owner: "dev", role: "developer", ttlSeconds: 60 });
  const resultado = await nextAction({ project: data.root, renewClaim: true });
  assert.equal(resultado.active.claim.renewed_while_waiting_for_owner, undefined);
  assert.ok(resultado.active.claim.expires_in_seconds <= 60);
});


// 5.3.0 renovaba sólo el claim del orquestador, así que un auditor parado
// esperando una decisión del propietario perdía el claim igual: la espera era
// del propietario y el reloj se lo cobraba al agente.
test("la espera declarada renueva el claim del rol que esté esperando", async (t) => {
  const data = await fixture("espera-declarada"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev-1", role: "developer", ttlSeconds: 60 });
  await askOwnerDecision({ project: data.root, id: "UNIT-NEXT", claimId: claim.claim_id, owner: "dev-1",
    question: "¿El criterio 4 se cubre aquí o lo asume la unit de migración?" });

  const renovado = await nextAction({ project: data.root, renewClaim: true });
  assert.equal(renovado.active.claim.renewed_while_waiting_for_owner, true);
  assert.ok(renovado.active.claim.expires_in_seconds > 60);
  assert.equal(renovado.active.claim.role, "developer", "no es sólo cosa del orquestador");

  // Y el paso siguiente es esperar, con la pregunta delante: repetirla cada
  // turno es lo que hace que el propietario deje de leerlas.
  assert.match(renovado.next.do, /Esperar la decisión del propietario/);
  assert.match(renovado.next.why, /criterio 4/);
  assert.match(renovado.next.command, /await:owner:resolve --id UNIT-NEXT/);
  assert.equal(renovado.active.awaiting_owner.asked_by, "developer");
});


// Con la ventana viva, el paso lleva las rutas exactas que code:run:audit exige,
// y dice cuánto le queda antes de que haya que volver a pedirla.
test("con la ventana viva, next entrega las rutas de proposal y approval", async (t) => {
  const data = await fixture("ventana-viva"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 300 });
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-NEXT",
    command: "node --version", claimId: claim.claim_id, owner: "dev", expiresInSeconds: 3600 });
  const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path,
    approvedBy: "owner", apply: true });

  const report = await nextAction({ project: data.root });
  assert.equal(report.active.execution_window.ready, true);
  assert.equal(report.active.execution_window.proposal.path, proposal.path);
  assert.equal(report.active.execution_window.approval.path, approval.path);
  assert.ok(report.active.execution_window.approval.expires_in_seconds > 3000);
});
