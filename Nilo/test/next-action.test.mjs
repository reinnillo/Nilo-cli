import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { DEFAULT_CLAIM_TTL_SECONDS, bindClaim, claimBlock, claimWorkItem } from "#work/claims";
import { blockOf } from "#work/blocks";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { harnessPaths, resolveProject } from "#core/paths";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { contextVerdict } from "#agents/session-context";
import { writeDecision } from "#work/reservations";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { checkCliCommand } from "#cli/arguments";
import { runCli } from "#cli/cli";
import { qualityDoctor } from "#quality/quality-doctor";
import { addAuthorizedWorkItem, asExistingInstallation, planningSession } from "./support/planning.mjs";
import { sessionHook } from "#agents/agents";
import { setSessionPurpose } from "#agents/session-purpose";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";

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

test("next usa la sesión explícita de la conversación y no la última sesión histórica", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-session-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: parent, name: "Next" }));
  await asExistingInstallation(parent);
  await startAgentSession({ project: parent, provider: "codex", sessionId: "SESION-A" });
  await startAgentSession({ project: parent, provider: "codex", sessionId: "SESION-B" });
  const path = join(parent, ".Nilo", "runtime", "agents", "sessions", "SESION-B.json");
  const latest = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...latest, started_at: "9999-01-01T00:00:00.000Z" }));
  const report = await nextAction({ project: parent, sessionId: "SESION-A" });
  assert.match(report.next.command, /--session-id SESION-A/);
  for (const sessionId of [undefined, "DESCONOCIDA"]) {
    const next = (await nextAction({ project: parent, sessionId })).next;
    assert.doesNotMatch(JSON.stringify(next), /SESION-A|SESION-B/);
    assert.match(JSON.stringify(next.prerequisites), /SessionStart/);
    assert.equal(next.prerequisites[0].command, "nilo next --session-id SESSION");
  }
});

test("next no convierte un almacén de sesiones o delegaciones corrupto en ausencia", async (t) => {
  const data = await fixture("corrupt-agent-store");
  t.after(data.cleanup);
  const directories = ["sessions", "delegations"];
  for (const directory of directories) {
    const path = join(data.root, ".Nilo", "runtime", "agents", directory, "corrupt.json");
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "{");
    // La decisión lee su sesión por su id y todas las delegaciones abiertas (N1, 1.0.25): lo que lee y está roto sube.
    await assert.rejects(nextAction({ project: data.root, ...(directory === "sessions" ? { sessionId: "corrupt" } : {}) }), /JSON|position|property/i);
    await rm(path);
  }
});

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

// H1 (9.0.0): las pruebas corren en el host; desde 13.0.0 es el único carril. Ninguna unit, sea cual sea su
// riesgo o tipo, anuncia un bloqueo de aislamiento ni manda a aprovisionar: ni next ni quality:doctor.
for (const [nombre, opciones] of [["alto", { risk: "high" }], ["codigo-medio", { risk: "medium", code: true }], ["general-medio", { risk: "medium" }]]) {
  test(`en el host, una unit ${nombre} no anuncia bloqueo de aislamiento ni manda a aprovisionar`, async (t) => {
    const data = await fixture(`host-${nombre}`, opciones); t.after(data.cleanup);
    const report = await nextAction({ project: data.root });
    assert.equal("isolation_verified" in report, false);
    assert.equal(report.blockers.some((entry) => /RUNNER|ISOLATION/.test(entry.code ?? "")), false);
    assert.doesNotMatch(JSON.stringify(report), /tools:ensure/);
    const doctor = await qualityDoctor(data.root);
    assert.equal("isolation" in doctor, false);
    assert.equal(doctor.decisions.some((entry) => /RUNNER|ISOLATION/.test(entry.code ?? "")), false);
    assert.doesNotMatch(doctor.warnings.join(" | "), /RUNNER-PROVISION-REQUIRED|ISOLATION-RUNNER-UNAVAILABLE/);
  });
}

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

// L3 (9.0.0): un claim no se renueva. Vive mientras su subagente, y su TTL de
// 4 h es una red: next no interrumpe el trabajo para renovarlo, y heartbeat
// ya no existe.
test("un claim por vencer no manda renovarlo: next sigue con el paso de la unit", async (t) => {
  const data = await fixture("por-vencer"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer" });
  assert.equal(Date.parse(claim.expires_at) - Date.parse(claim.acquired_at), DEFAULT_CLAIM_TTL_SECONDS * 1000);
  assert.equal(DEFAULT_CLAIM_TTL_SECONDS, 4 * 60 * 60, "el TTL por defecto es la red de 4 h");
  assert.equal(claim.heartbeat_at, undefined);
  // A un minuto de vencer, next sigue con la unit: no hay renovación que proponer.
  const path = join(data.root, ".Nilo", "runtime", "claims", "UNIT-NEXT.json");
  await writeFile(path, JSON.stringify({ ...claim, expires_at: new Date(Date.now() + 60_000).toISOString() }), "utf8");
  const report = await nextAction({ project: data.root });
  assert.equal(report.active.claim.claim_id, claim.claim_id);
  assert.doesNotMatch(report.next.command, /heartbeat/);
  await assert.rejects(() => runCli(["heartbeat", "--id", "UNIT-NEXT", "--claim-id", claim.claim_id, "--owner", "dev"]),
    /heartbeat se retiró en 9\.0\.0: un claim no se renueva/);
});

// El gate de escritura (L1, 9.0.0) decide con el agente que escribe: el suyo
// escribe en su reserva y la extiende fuera de toda reserva viva; el resto,
// también el orchestrator, no pisa lo reservado. `next --write-path` da el mismo
// veredicto sin registrar nada.
test("next responde el veredicto del gate para una ruta y un agente, sin registrar la extensión", async (t) => {
  const data = await fixture("write-set"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev", role: "developer", ttlSeconds: 300 });
  await bindClaim({ project: data.root, claimId: claim.claim_id, agentId: "ag-dev" });

  const dentro = await nextAction({ project: data.root, writePath: "src/app.mjs", agentId: "ag-dev" });
  assert.equal(dentro.write.decision, "allow");
  assert.equal(dentro.write.path, "src/app.mjs");

  const fuera = await nextAction({ project: data.root, writePath: "otro/app.mjs", agentId: "ag-dev" });
  assert.equal(fuera.write.decision, "allow");
  assert.equal(fuera.write.extension, true);
  assert.match(fuera.write.reason, /se suma a la reserva de UNIT-NEXT/);
  assert.equal((await nextAction({ project: data.root, writePath: "otro/app.mjs" })).write.extension, undefined,
    "next no registra: la ruta sigue sin reservar");

  const ajena = await nextAction({ project: data.root, writePath: "src/app.mjs" });
  assert.equal(ajena.write.decision, "deny", "el orchestrator no escribe en la reserva de una unit");
  assert.match(ajena.write.reason, /reserva de UNIT-NEXT \(dev \(agente ag-dev\), developer\)/);

  // Sin --write-path el payload no crece: se reinyecta en cada turno.
  assert.equal((await nextAction({ project: data.root })).write, undefined);
});

// P3 (8.0.0): cada `ask` llegaba al propietario por algo que sólo el flujo
// puede arreglar. El gate permite o deniega, y cada denegación dice por qué.
test("el veredicto de escritura nunca pregunta: permite o deniega con el motivo", async (t) => {
  const data = await fixture("write-nunca-pregunta"); t.after(data.cleanup);
  // El estado del arnés no es producto: lo que redacta un agente se permite sin reserva (I1, 21.1.0).
  assert.equal((await writeDecision(data.root, ".Nilo/runtime/planning/U.json")).decision, "allow");
  assert.equal((await writeDecision(data.root, ".claude/settings.json")).decision, "allow");
  // Sin reservas vivas, la escritura no es de ninguna unit.
  assert.equal((await writeDecision(data.root, "notas/idea.md")).decision, "allow");
  const casos = {
    "sin ruta": [await writeDecision(data.root, null), /ruta/],
    "vista derivada": [await writeDecision(data.root, ".Nilo/work/index.json"), /nilo work:(add|place|plan:write)/],
    "estado de la CLI": [await writeDecision(data.root, ".Nilo/runtime/claims/U.json"), /nilo claim/],
  };
  for (const [caso, [verdict, remedy]] of Object.entries(casos)) {
    assert.equal(verdict.decision, "deny", caso);
    assert.match(verdict.reason, remedy, caso);
  }
});

// C1 (15.0.0): la medida sólo informa. Hasta 14.x relevaba al 30 % de la ventana.
test("el veredicto de contexto mide sin umbral ni acción, y dice de dónde sale la medida", () => {
  const window = 1_000_000;
  const at = (pct) => contextVerdict({ contextTokens: (pct * window) / 100, contextLimit: window, source: "statusline" });
  for (const pct of [0, 19, 20, 30, 50, 128]) {
    const verdict = at(pct);
    assert.equal(verdict.used_pct, pct);
    for (const retired of ["action", "advice", "hand_off_pct", "prepare_handoff_pct"]) assert.equal(verdict[retired], undefined, `${pct} % ${retired}`);
  }
  const medida = at(30);
  assert.equal(medida.window, window);
  assert.equal(medida.source, "statusline");
  assert.equal(medida.window_source, undefined, "la ventana sale de la misma fuente");
  assert.equal(contextVerdict({ contextTokens: 10, contextLimit: 100 }).source, "explicit");
  assert.equal(contextVerdict({ contextTokens: 10, contextLimit: 100, source: "transcript", windowSource: "env" }).window_source, "env");
  // Sin medición no se inventa un porcentaje.
  assert.equal(contextVerdict({}).measured, false);
  assert.equal(contextVerdict({}).used_pct, undefined);
});

/** Valores de contenido que pone quien planifica; nada que el estado ya sepa. */
const CONTENIDO = {
  SESSION: "SESION-N1", INITIATIVE: "iniciativa-n1", PLANNER: "planner-n1", "claude|codex|generic": "codex",
};
const TEXTOS = { goal: "Registrar la primera unit del proyecto", objective: "Planificar la primera unit del proyecto",
  "phase-title": "Fase inicial",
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

/** La CLI desde la raíz del proyecto, como la corre la sesión: los ficheros de entrada son relativos al cwd (E1, 20.1.0). */
async function cli(args) {
  const original = console.log;
  const cwd = process.cwd();
  let output = "";
  console.log = (value) => { output += value; };
  if (args.includes("--project")) process.chdir(args[args.indexOf("--project") + 1]);
  try { await runCli(args); } finally { console.log = original; process.chdir(cwd); }
  return output;
}

// `next` sugería `work:add --id ID --goal TEXT --kind code|general`: fallaba en
// el primer argumento, le faltaban unos quince y tres comandos previos. Desde
// 15.0.0 (F1) el paso es del orchestrator con su sesión, y la vía del planner va
// en las alternativas.
test("en un proyecto vacío, next da el work:add del orchestrator con su sesión y la unit nace suya", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-vacio-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "vacio");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vacio" }));
  const root = await resolveProject(created);
  // Una instalación existente: la nueva exploraría primero (explore.test lo prueba).
  await asExistingInstallation(root);
  // Lo que escribe quien planifica: la unit en un fichero (W1).
  await writeFile(join(root, "primera-unit.json"), JSON.stringify({ goal: TEXTOS.goal, kind: "general", assigned_role: "orchestrator",
    placement: { initiative: CONTENIDO.INITIATIVE, stream: { id: "arranque", title: "Arrancar el proyecto" }, initiative_purpose: "Arrancar el proyecto con su primer análisis",
      initiative_release: "El análisis inicial publicado", phase_title: TEXTOS["phase-title"], phase_kind: "planeacion", phase_deliverable: "El análisis inicial",
      phase_exit_criteria: "El análisis está revisado", block_scope: ["docs/**"],
      block_title: TEXTOS["block-title"] } }), "utf8");

  // La sesión del orchestrator la abre el hook de SessionStart (S1, 14.0.0), no un paso de next.
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-VACIO" } });
  // Viene a trabajar la cola (SES1, 1.4.0): hasta decirlo, recibe un resumen.
  await setSessionPurpose({ project: root, sessionId: "S-VACIO", purpose: "work", env: {} });
  const payload = await nextAction({ project: root, sessionId: "S-VACIO" });
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 4096, "el paso sigue cabiendo en un turno");
  assert.equal(payload.next.command, "nilo work:add --from PATH --session-id S-VACIO");
  assert.equal(payload.next.prerequisites, undefined, "la sesión ya existe: no hay nada que hacer antes");
  await cli([...rellenar(payload.next.command), "--project", root]);
  const { item } = await getWorkItem(root, "iniciativa-n1/U-000");
  assert.equal(item.status, "READY");
  assert.deepEqual(item.created_by, { agent_id: "orchestrator", session_id: "S-VACIO", planning_context: CONTENIDO.INITIATIVE });
});

// #67: una sesión ligada a una unit también planifica, así que next la usa en
// vez de pedir otra; desde 20.0.0 (P1) firma ella el work:add, sin planner.
test("con sólo una sesión ligada a una unit, next planifica con ella y llega a work:add", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-ligada-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "ligada");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ligada" }));
  const root = await resolveProject(created);
  await asExistingInstallation(root);
  await writeFile(join(root, "primera-unit.json"), JSON.stringify({ goal: TEXTOS.goal, kind: "general", assigned_role: "orchestrator",
    placement: { initiative: CONTENIDO.INITIATIVE, stream: { id: "arranque", title: "Arrancar el proyecto" }, initiative_purpose: "Arrancar el proyecto con su primer análisis",
      initiative_release: "El análisis inicial publicado", phase_title: TEXTOS["phase-title"], phase_kind: "planeacion", phase_deliverable: "El análisis inicial",
      phase_exit_criteria: "El análisis está revisado", block_scope: ["docs/**"],
      block_title: TEXTOS["block-title"] } }), "utf8");
  // La sesión quedó ligada a una unit que ya se cerró.
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "SESION-LIGADA" });
  const sessionPath = join(harnessPaths(root).runtime, "agents", "sessions", `${session.session_id}.json`);
  await writeFile(sessionPath, JSON.stringify({ ...JSON.parse(await readFile(sessionPath, "utf8")), work_item_id: "UNIT-CERRADA" }), "utf8");

  const { next } = await nextAction({ project: root, sessionId: "SESION-LIGADA" });
  assert.equal(next.command, "nilo work:add --from PATH --session-id SESION-LIGADA");
  assert.equal(next.prerequisites, undefined, "la sesión ya existe: no hay que delegar ni reclamar nada antes");
  await cli([...rellenar(next.command), "--project", root]);
  assert.equal((await getWorkItem(root, "iniciativa-n1/U-000")).item.status, "READY");
});

test("en AUDITING, next distingue un claim que nunca existió de uno vencido, y escribe el claim vivo", async (t) => {
  // Con riesgo alto el bloque lo juzga un auditor (A1, 20.0.0).
  const data = await fixture("auditoria-claims", { code: true, risk: "high" }); t.after(data.cleanup);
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

  // Sin delegación de auditor, el claim no es del orchestrator: primero se delega el bloque (#61; U1, 9.0.0).
  const block = (await blockOf(data.root, "UNIT-NEXT")).ref;
  const sessionId = await planningSession(data.root);
  const sinClaim = (await nextAction({ project: data.root, sessionId })).next;
  assert.match(sinClaim.command, new RegExp(`^nilo delegation:add --session-id (?!SESSION)\\S+ --block ${block} --role auditor --agent-id ID `));
  assert.doesNotMatch(sinClaim.why, /venci/);
  // N1 (22.4.1): el paso lleva lo que delega, con el riesgo del bloque y la sesión que delega.
  const delegating = sinClaim.command.match(/--session-id (\S+)/)[1];
  const { listAgentSessions } = await import("#agents/agents");
  const provider = (await listAgentSessions(data.root)).find((entry) => entry.session_id === delegating).provider;
  // Con quién lo ejecuta (E1, 22.5.0): el auditor corre en la sesión principal.
  assert.deepEqual(sinClaim.delegation, { role: "auditor", block, risk: "high", session_id: delegating, provider,
    executor: { provider, surface: "subagent", why: "auditor corre en la sesión principal" } });

  const claim = await claimBlock({ project: data.root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  // Con el claim vivo el paso es auditar directamente (C1, 5.12.0), con el claim escrito.
  const vivo = (await nextAction({ project: data.root })).next;
  assert.match(vivo.command, new RegExp(`^nilo code:block:audit --block ${block} --agent-id aud-1 --claim-id ${claim.claim_id} `));

  const claimPath = join(harnessPaths(data.root).claims, "UNIT-NEXT.json");
  await writeFile(claimPath, JSON.stringify({ ...claim, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
  const vencido = (await nextAction({ project: data.root, sessionId })).next;
  assert.match(vencido.command, new RegExp(`^nilo delegation:add --session-id (?!SESSION)\\S+ --block ${block} --role auditor --agent-id aud-1 `));
  assert.match(vencido.why, /el claim del auditor aud-1 venció/);
});

test("el claim de un rol delegado lo toma el subagente: next delega primero y después lo nombra (#61)", async (t) => {
  const data = await fixture("claim-delegado", { code: true }); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: "UNIT-NEXT" });
  const sinDelegacion = (await nextAction({ project: data.root, sessionId: await planningSession(data.root) })).next;
  assert.match(sinDelegacion.command, /^nilo delegation:add --session-id (?!SESSION)\S+ --id UNIT-NEXT --role developer --agent-id ID /);
  assert.equal(sinDelegacion.guide, "delegation-launch");
  assert.match(sinDelegacion.why, /DEVELOPING/, "conserva por qué toca este rol");

  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-61", workItemId: "UNIT-NEXT" });
  assert.match((await nextAction({ project: data.root, sessionId: "S-61" })).next.command, /--session-id S-61 /, "la sesión que ya existe");
  const delegation = await createDelegation({ project: data.root, sessionId: "S-61", id: "UNIT-NEXT", role: "developer",
    agentId: "dev-61", objective: "Implementar la unit delegada" });
  const conDelegacion = (await nextAction({ project: data.root })).next;
  assert.equal(conDelegacion.command, "nilo claim --id UNIT-NEXT --owner dev-61 --role developer");
  assert.deepEqual(conDelegacion.actor, { role: "developer", agent_id: "dev-61", delegation_id: delegation.delegation_id });
  assert.match(conDelegacion.why, /lo ejecuta el subagente dev-61/);
  assert.ok(delegation.launch_prompt.includes(`\`${conDelegacion.command}\``), "el mismo claim que trae su launch_prompt");

  await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev-61", role: "developer", ttlSeconds: 900 });
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo code:run:develop --id UNIT-NEXT --agent-id dev-61 /);
});

test("un rol sin asignar no pasa por delegation:add y uno asignado sí (#61)", async (t) => {
  const data = await fixture("claim-propio"); t.after(data.cleanup);
  const general = (await nextAction({ project: data.root })).next;
  assert.equal(general.command, "nilo claim --id UNIT-NEXT --owner OWNER --role ROLE");
  const designer = await fixture("claim-designer", { assignedRole: "ui-ux" }); t.after(designer.cleanup);
  assert.match((await nextAction({ project: designer.root, sessionId: await planningSession(designer.root) })).next.command, /^nilo delegation:add .*--role ui-ux /);
  // Sin una sesión identificada no hay a quién atribuir la capacidad de delegar: next pide identificarla.
  assert.equal((await nextAction({ project: designer.root })).next.command, "nilo next --session-id SESSION");
});

test("la comprobación de parseo rechaza lo que la CLI no acepta, sin ejecutar nada", () => {
  assert.deepEqual(checkCliCommand("nilo claim --id UNIT --owner OWNER --role auditor"), { ok: true, errors: [] });
  assert.deepEqual(checkCliCommand("nilo claim --id UNIT --owner OWNER").errors, ["falta --role"]);
  const unknown = checkCliCommand("nilo reclamar --id UNIT").errors;
  assert.equal(unknown.length, 1);
  assert.match(unknown[0], /^Comando desconocido: reclamar;/);
  assert.match(checkCliCommand("nilo claim --id UNIT --owner OWNER --role auditor --prisa 1").errors.join(), /Argumento desconocido: --prisa/);
  assert.match(checkCliCommand("nilo release --id UNIT --claim-id --owner dev").errors.join(), /--claim-id sin valor/);
  assert.match(checkCliCommand("nilo delegation:add --session-id S --role developer --agent-id P --objective TEXT").errors.join(),
    /falta una de --id \| --block/);
  assert.deepEqual(checkCliCommand('nilo quality:validation:add --id V --category unit --scope project --command "node --test --watch" --apply').errors, [],
    "un valor entre comillas no se confunde con flags");
});

// #80: el write-gate juzgaba sólo contra la unit que elegía next. Ahora juzga
// contra todas las reservas vivas, y una unit delegada que nadie reclamó no
// reserva nada todavía (L1, 9.0.0).
test("el write-gate juzga contra todas las reservas vivas, no sólo contra la unit que elige next", async (t) => {
  const data = await fixture("gate-paralelo"); t.after(data.cleanup);
  for (const [id, path] of [["UNIT-B", "lib/**"], ["UNIT-C", "web/**"]]) {
    await addAuthorizedWorkItem({ project: data.root, id, goal: `Trabajar ${id} en paralelo`, risk: "medium",
      readSet: [path], writeSet: [path], acceptance: ["ok"], tests: ["node --version"] });
  }
  const primera = await claimWorkItem({ project: data.root, id: "UNIT-NEXT", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  const segunda = await claimWorkItem({ project: data.root, id: "UNIT-B", owner: "dev-2", role: "developer", ttlSeconds: 300 });
  await bindClaim({ project: data.root, claimId: primera.claim_id, agentId: "ag-1" });
  await bindClaim({ project: data.root, claimId: segunda.claim_id, agentId: "ag-2" });

  const gate = async (path, agentId = null) => (await nextAction({ project: data.root, writePath: path, agentId })).write;
  assert.equal((await gate("src/a.mjs", "ag-1")).decision, "allow");
  const propia = await gate("lib/b.mjs", "ag-2");
  assert.equal(propia.decision, "allow", "la reserva viva de la segunda unit la autoriza aunque next elija la primera");
  assert.match(propia.reason, /reserva de UNIT-B/);
  const cruzada = await gate("lib/b.mjs", "ag-1");
  assert.equal(cruzada.decision, "deny");
  assert.match(cruzada.reason, /reserva de UNIT-B \(dev-2 \(agente ag-2\), developer\)/);
  assert.equal((await gate("web/c.mjs")).decision, "allow", "UNIT-C no está reclamada: su write-set no es de nadie todavía");
});
