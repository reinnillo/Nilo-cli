import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { claimWorkItem } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { askOwnerDecision, resolveOwnerDecision } from "#work/owner-decision";
import { prepareClose } from "#governance/close";
import { approveExecutionProposal, createExecutionProposal } from "#execution/execution";
import { harnessPaths, resolveProject } from "#core/paths";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { contextVerdict, writeVerdict } from "#work/next";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { checkCliCommand, runCli } from "#cli/cli";
import { qualityDoctor } from "#quality/quality-doctor";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { createDelegation, startAgentSession } from "#agents/agents";

const CODE_UNIT = Object.freeze({
  id: "UNIT-NEXT", title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --version" },
});

async function fixture(name, { risk = "medium", code = false, assignedRole = null } = {}) {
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
    ...(code ? { kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" } : assignedRole ? { assignedRole } : {}) });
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
  assert.equal(fuera.write.decision, "deny");
  assert.match(fuera.write.reason, /fuera del write_set de UNIT-NEXT/);
  assert.match(fuera.write.reason, /nilo work:amend --id UNIT-NEXT /);

  // Sin --write-path el payload no crece: se reinyecta en cada turno.
  assert.equal((await nextAction({ project: data.root })).write, undefined);
});

// P3 (8.0.0): cada `ask` llegaba al propietario por algo que sólo el flujo
// puede arreglar. El gate permite o deniega, y cada denegación lleva el
// comando con el que el agente sigue sin esperar a nadie.
test("el veredicto de escritura nunca pregunta: permite o deniega con el comando que lo resuelve", () => {
  const active = { unit_id: "U", claim: { claim_id: "c" }, write_set: ["src/**"] };
  const items = [{ id: "U", status: "IN_PROGRESS", write_set: ["src/**"], assigned_role: "developer" }];
  // Gobernar .Nilo con el write_set de una unit dejaría al propietario sin poder
  // registrar nada del propio flujo.
  assert.equal(writeVerdict(active, ".Nilo/runtime/claims/U.json").decision, "allow");
  assert.equal(writeVerdict(active, ".claude/settings.json").decision, "allow");
  assert.equal(writeVerdict(active, "src/a.mjs").decision, "allow");
  // Sin trabajo reclamado y sin unit abierta que la cubra, la escritura no es del flujo.
  assert.equal(writeVerdict(null, "notas/idea.md", null, { claims: [], items }).decision, "allow");

  const casos = {
    "fuera del write_set": [writeVerdict(active, "docs/otro.md"), /nilo work:amend --id U /],
    "unit sin claim": [writeVerdict({ unit_id: "U", claim: null, write_set: ["src/**"] }, "src/app.mjs", null, { items }), /nilo claim --id U --owner AGENT_ID --role developer/],
    "unit sin write_set": [writeVerdict({ unit_id: "U", claim: { claim_id: "c" }, write_set: [] }, "src/app.mjs"), /nilo work:amend --id U /],
    "sin ruta": [writeVerdict(active, null), /ruta/],
    "vista derivada": [writeVerdict(active, ".Nilo/work/index.json"), /nilo work:(add|place|plan:write)/],
  };
  for (const [caso, [verdict, remedy]] of Object.entries(casos)) {
    assert.equal(verdict.decision, "deny", caso);
    assert.match(verdict.reason, remedy, caso);
  }
});

// El propietario no quiere llegar nunca a la compactación: sobre la ventana
// real, el relevo se prepara al 20 % y ocurre al 30 % (C2, 6.0.0).
test("el veredicto de contexto releva al 30 % de la ventana real y dice de dónde sale la medida", () => {
  const window = 1_000_000;
  const at = (pct) => contextVerdict({ contextTokens: (pct * window) / 100, contextLimit: window, source: "statusline" });
  for (const pct of [0, 10, 19]) assert.equal(at(pct).action, "CONTINUE", `${pct} %`);
  for (const pct of [20, 25, 29]) assert.equal(at(pct).action, "PREPARE-HANDOFF", `${pct} %`);
  for (const pct of [30, 50, 128]) assert.equal(at(pct).action, "HAND-OFF-NOW", `${pct} %`);
  const relevo = at(30);
  assert.equal(relevo.used_pct, 30);
  assert.equal(relevo.window, window);
  assert.equal(relevo.source, "statusline");
  assert.equal(relevo.window_source, undefined, "la ventana sale de la misma fuente");
  assert.match(relevo.advice, /HANDOFF\.md/);
  assert.equal(contextVerdict({ contextTokens: 10, contextLimit: 100 }).source, "explicit");
  assert.equal(contextVerdict({ contextTokens: 10, contextLimit: 100, source: "transcript", windowSource: "env" }).window_source, "env");
  // Sin medición no se inventa un porcentaje.
  assert.equal(contextVerdict({}).measured, false);
  assert.equal(contextVerdict({}).used_pct, undefined);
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

/** Valores de contenido que pone quien planifica; nada que el estado ya sepa. */
const CONTENIDO = {
  SESSION: "SESION-N1", INITIATIVE: "iniciativa-n1", PLANNER: "planner-n1", "claude|codex|generic": "codex",
};
const TEXTOS = { goal: "Registrar la primera unit del proyecto", objective: "Planificar la primera unit del proyecto",
  "skill-reason": "La planificación no necesita capability adicional", "phase-title": "Fase inicial", "session-title": "Tramo inicial",
  "block-title": "Bloque inicial" };

function rellenar(command) {
  const tokens = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]).slice(1);
  return tokens.map((token, index) => {
    const flag = tokens[index - 1]?.replace(/^--/, "");
    if (token === "TEXT") return TEXTOS[flag];
    if (token === "PATH" && flag === "from") return "primera-unit.json";
    return CONTENIDO[token] ?? token;
  });
}

async function cli(args) {
  const original = console.log;
  let output = "";
  console.log = (value) => { output += value; };
  try { await runCli(args); } finally { console.log = original; }
  return output;
}

// `next` sugería `work:add --id ID --goal TEXT --kind code|general`: fallaba en
// el primer argumento, le faltaban unos quince y tres comandos previos.
test("en un proyecto vacío, next da la secuencia real hasta la primera unit y escribe lo que ya sabe", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-vacio-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "vacio");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vacio" }));
  const root = await resolveProject(created);
  // Lo que escribe quien planifica: la unit en un fichero (W1).
  await writeFile(join(root, "primera-unit.json"), JSON.stringify({ goal: TEXTOS.goal, kind: "general", assigned_role: "planner",
    placement: { initiative: CONTENIDO.INITIATIVE, phase_title: TEXTOS["phase-title"], phase_kind: "analisis", phase_deliverable: "El análisis inicial",
      phase_exit_criteria: "El análisis está revisado", session_title: TEXTOS["session-title"], session_goal: "Registrar la primera unit", block_scope: ["docs/**"],
      block_title: TEXTOS["block-title"] } }), "utf8");

  const ejecutados = [];
  for (let paso = 0; paso < 6; paso += 1) {
    const payload = await nextAction({ project: root });
    if (payload.open_units) break;
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 4096, "la secuencia completa sigue cabiendo en un turno");
    const pendiente = payload.next.prerequisites?.[0]?.command ?? payload.next.command;
    assert.doesNotMatch(pendiente, /UUID/, `next dejó sin escribir un valor que el estado ya conoce: ${pendiente}`);
    const args = rellenar(pendiente);
    assert.ok(args.every((value) => typeof value === "string"), `marcador sin rellenar en ${pendiente}`);
    ejecutados.push(args[0]);
    await cli([...args, "--project", root]);
  }
  assert.deepEqual(ejecutados, ["session:start", "claim:planning", "delegation:add", "work:add"]);
  assert.equal((await getWorkItem(root, "iniciativa-n1/U-000")).item.status, "READY");
});

// #67: una sesión ligada a una unit también delega planificación, así que next
// la usa en vez de pedir otra, y la secuencia llega a work:add con ella.
test("con sólo una sesión ligada a una unit, next delega la planificación desde ella", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-ligada-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "ligada");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ligada" }));
  const root = await resolveProject(created);
  await writeFile(join(root, "primera-unit.json"), JSON.stringify({ goal: TEXTOS.goal, kind: "general", assigned_role: "planner",
    placement: { initiative: CONTENIDO.INITIATIVE, phase_title: TEXTOS["phase-title"], phase_kind: "analisis", phase_deliverable: "El análisis inicial",
      phase_exit_criteria: "El análisis está revisado", session_title: TEXTOS["session-title"], session_goal: "Registrar la primera unit", block_scope: ["docs/**"],
      block_title: TEXTOS["block-title"] } }), "utf8");
  // La sesión quedó ligada a una unit que ya se cerró.
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "SESION-LIGADA", supportsSubagents: true });
  const sessionPath = join(harnessPaths(root).runtime, "agents", "sessions", `${session.session_id}.json`);
  await writeFile(sessionPath, JSON.stringify({ ...JSON.parse(await readFile(sessionPath, "utf8")), work_item_id: "UNIT-CERRADA" }), "utf8");

  const ejecutados = [];
  for (let paso = 0; paso < 5; paso += 1) {
    const payload = await nextAction({ project: root });
    if (payload.open_units) break;
    const pendiente = payload.next.prerequisites?.[0]?.command ?? payload.next.command;
    if (pendiente.startsWith("nilo delegation:add")) assert.match(pendiente, /--session-id SESION-LIGADA /);
    const args = rellenar(pendiente);
    ejecutados.push(args[0]);
    await cli([...args, "--project", root]);
  }
  assert.deepEqual(ejecutados, ["claim:planning", "delegation:add", "work:add"]);
  assert.equal((await getWorkItem(root, "iniciativa-n1/U-000")).item.status, "READY");
});

test("en AUDITING, next distingue un claim que nunca existió de uno vencido, y escribe el claim vivo", async (t) => {
  const data = await fixture("auditoria-claims", { code: true }); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: "UNIT-NEXT" });
  const developer = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 900 });
  await mkdir(join(data.root, "src"), { recursive: true });
  await writeFile(join(data.root, "src", "helper.mjs"), "export const helper = 1;\n", "utf8");
  const delegations = join(harnessPaths(data.root).runtime, "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  await writeFile(join(delegations, "entrega.json"), JSON.stringify({ delegation_id: "entrega", work_item_id: "UNIT-NEXT",
    agent_id: "dev", to_role: "developer", status: "DISPATCHED" }), "utf8");
  await recordDeveloperRound({ project: data.root, id: "UNIT-NEXT", agentId: "dev", claimId: developer.claim_id, delegationId: "entrega",
    response: { summary: "Helper de rutas implementado en src/helper.mjs", files_changed: ["src/helper.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });

  // Sin delegación de auditor, el claim no es del orchestrator: primero se delega (#61).
  const sinClaim = (await nextAction({ project: data.root })).next;
  assert.match(sinClaim.command, /^nilo delegation:add --session-id (?!SESSION)\S+ --id UNIT-NEXT --role auditor --agent-id ID /);
  assert.doesNotMatch(sinClaim.why, /venci/);

  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  // Con el runner aislado el paso es auditar directamente (C1, 5.12.0), con el claim vivo escrito.
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"e".repeat(64)}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const vivo = (await nextAction({ project: data.root })).next;
  assert.match(vivo.command, new RegExp(`^nilo code:run:audit --id UNIT-NEXT --agent-id ID --claim-id ${claim.claim_id} `));

  const claimPath = join(harnessPaths(data.root).claims, "UNIT-NEXT.json");
  await writeFile(claimPath, JSON.stringify({ ...claim, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
  const vencido = (await nextAction({ project: data.root })).next;
  assert.match(vencido.command, /^nilo delegation:add --session-id (?!SESSION)\S+ --id UNIT-NEXT --role auditor --agent-id aud-1 /);
  assert.match(vencido.why, /el claim del auditor aud-1 venció/);
});

test("el claim de un rol delegado lo toma el subagente: next delega primero y después lo nombra (#61)", async (t) => {
  const data = await fixture("claim-delegado", { code: true }); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: "UNIT-NEXT" });
  const sinDelegacion = (await nextAction({ project: data.root })).next;
  assert.match(sinDelegacion.command, /^nilo delegation:add --session-id (?!SESSION)\S+ --id UNIT-NEXT --role developer --agent-id ID /);
  assert.equal(sinDelegacion.guide, "delegation-launch");
  assert.match(sinDelegacion.why, /DEVELOPING/, "conserva por qué toca este rol");

  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-61", supportsSubagents: true, workItemId: "UNIT-NEXT" });
  assert.match((await nextAction({ project: data.root })).next.command, /--session-id S-61 /, "la sesión que ya existe");
  const delegation = await createDelegation({ project: data.root, sessionId: "S-61", id: "UNIT-NEXT", role: "developer",
    agentId: "dev-61", objective: "Implementar la unit delegada", skillDecision: { mode: "none", reason: "Sin capability adicional." } });
  const conDelegacion = (await nextAction({ project: data.root })).next;
  assert.equal(conDelegacion.command, "nilo claim --id UNIT-NEXT --owner dev-61 --role developer");
  assert.deepEqual(conDelegacion.actor, { role: "developer", agent_id: "dev-61", delegation_id: delegation.delegation_id });
  assert.match(conDelegacion.why, /lo ejecuta el subagente dev-61/);
  assert.ok(delegation.launch_prompt.includes(`\`${conDelegacion.command}\``), "el mismo claim que trae su launch_prompt");

  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev-61", role: "developer", ttlSeconds: 900 });
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo code:run:develop --id UNIT-NEXT --agent-id dev-61 /);
});

test("el claim del orchestrator y un rol sin asignar no pasan por delegation:add (#61)", async (t) => {
  const data = await fixture("claim-propio"); t.after(data.cleanup);
  const general = (await nextAction({ project: data.root })).next;
  assert.equal(general.command, "nilo claim --id UNIT-NEXT --owner OWNER --role ROLE");
  const architect = await fixture("claim-architect", { assignedRole: "architect" }); t.after(architect.cleanup);
  assert.match((await nextAction({ project: architect.root })).next.command, /^nilo delegation:add .*--role architect /);
  await updateWorkItem(data.root, "UNIT-NEXT", { status: "AWAITING_ORCHESTRATOR" });
  const cierre = (await nextAction({ project: data.root })).next;
  assert.match(cierre.command, /^nilo claim --id UNIT-NEXT --owner OWNER --role orchestrator/);
});

test("la comprobación de parseo rechaza lo que la CLI no acepta, sin ejecutar nada", () => {
  assert.deepEqual(checkCliCommand("nilo claim --id UNIT --owner OWNER --role auditor"), { ok: true, errors: [] });
  assert.deepEqual(checkCliCommand("nilo claim --id UNIT --owner OWNER").errors, ["falta --role"]);
  assert.deepEqual(checkCliCommand("nilo reclamar --id UNIT").errors, ["Comando desconocido: reclamar"]);
  assert.match(checkCliCommand("nilo claim --id UNIT --owner OWNER --role auditor --prisa 1").errors.join(), /Argumento desconocido: --prisa/);
  assert.match(checkCliCommand("nilo release --id UNIT --claim-id --owner dev").errors.join(), /--claim-id sin valor/);
  assert.match(checkCliCommand("nilo delegation:add --session-id S --role planner --agent-id P --objective TEXT --skill-decision none --skill-reason TEXT").errors.join(),
    /falta una de --id \| --planning-context/);
  assert.equal(checkCliCommand('nilo execution:plan --work-item-id U --command "node --test --watch" --claim-id UUID --owner OWNER').ok, true,
    "un valor entre comillas no se confunde con flags");
});

// Un close:prepare que va a fallar no es un paso (#72): con el human gate
// pendiente, next lleva hasta la decisión que lo cumple, y close la cita.
test("con el human gate pendiente, next y close:prepare llevan a plantearlo y registrar la decisión", async (t) => {
  const data = await fixture("human-gate"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-GATE", goal: "Unit con human gate antes de cerrar",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"],
    humanGate: "El propietario confirma visualmente el cambio en producción" });
  await updateWorkItem(data.root, "UNIT-GATE", { status: "AWAITING_ORCHESTRATOR" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-GATE", owner: "owner", role: "orchestrator", ttlSeconds: 300 });
  const who = { project: data.root, id: "UNIT-GATE", claimId: claim.claim_id, owner: "owner" };

  const plantear = await nextAction({ project: data.root });
  assert.equal(plantear.next.command, `nilo await:owner --id UNIT-GATE --claim-id ${claim.claim_id} --owner owner`);
  assert.equal(plantear.next.owner_decision, true);
  await assert.rejects(() => prepareClose(who), /CLOSE-HUMAN-GATE-PENDING[\s\S]*nilo await:owner --id UNIT-GATE/);

  await askOwnerDecision(who);
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo await:owner:resolve --id UNIT-GATE /);
  await assert.rejects(() => prepareClose(who), /CLOSE-HUMAN-GATE-PENDING[\s\S]*nilo await:owner:resolve --id UNIT-GATE/);

  await resolveOwnerDecision({ ...who, decision: "Confirmado en producción: los estilos se ven bien" });
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo close:prepare --id UNIT-GATE /);
});

// #80: el write-gate juzgaba sólo contra la unit que elegía next, y una edición
// sin claim preguntaba al propietario aunque sólo el agente pudiera arreglarla.
test("el write-gate autoriza lo que cubre cualquier claim vivo y pide el claim al agente delegado que no lo tomó", async (t) => {
  const data = await fixture("gate-paralelo"); t.after(data.cleanup);
  for (const [id, path] of [["UNIT-B", "lib/**"], ["UNIT-C", "web/**"]]) {
    await addAuthorizedWorkItem({ project: data.root, id, goal: `Trabajar ${id} en paralelo`, risk: "medium",
      readSet: [path], writeSet: [path], acceptance: ["ok"], tests: ["node --version"] });
  }
  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  await claimWorkItem({ project: data.root, id: "UNIT-B", owner: "dev-2", role: "developer", ttlSeconds: 300 });
  // UNIT-C está delegada y su subagente escribe sin haberla reclamado.
  const delegations = join(harnessPaths(data.root).runtime, "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  await writeFile(join(delegations, "delegacion-c.json"), JSON.stringify({ delegation_id: "delegacion-c", work_item_id: "UNIT-C",
    agent_id: "dev-3", to_role: "developer", status: "DISPATCHED" }), "utf8");

  const gate = async (path) => (await nextAction({ project: data.root, writePath: path })).write;
  assert.equal((await gate("src/a.mjs")).decision, "allow");
  const segunda = await gate("lib/b.mjs");
  assert.equal(segunda.decision, "allow", "el claim vivo de la segunda unit la autoriza aunque next elija la primera");
  assert.match(segunda.reason, /UNIT-B.*dev-2/);
  const sinClaim = await gate("web/c.mjs");
  assert.equal(sinClaim.decision, "deny", "lo arregla el agente, no el propietario");
  assert.match(sinClaim.reason, /nilo claim --id UNIT-C --owner dev-3 --role developer/);
  assert.ok(checkCliCommand(sinClaim.reason.slice(sinClaim.reason.indexOf("nilo claim"))).ok);
  const fuera = await gate("otro/d.mjs");
  assert.equal(fuera.decision, "deny", "fuera de todo write-set lo resuelve el planner, no el propietario");
  assert.match(fuera.reason, /nilo work:amend --id UNIT-NEXT .*nilo work:add/);
});
