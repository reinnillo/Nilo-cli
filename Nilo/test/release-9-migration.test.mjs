import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { exists, harnessPaths } from "#core/paths";
import { sha256 } from "#core/json";
import { unitFile } from "#work/unit-ref";
import { createFinding } from "#governance/findings";
import { getWorkItem, listWorkItems, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { readCodeRun } from "#execution/code-run";
import { validateProject } from "#validation/validate";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, withClosedSibling, withoutJournal } from "./support/planning.mjs";
import { CODE_UNIT, DISCOVERY_L5, UNIT, entregar, proyecto } from "./support/code-cycle.mjs";

/**
 * G1 (9.0.0): un proyecto 8.1.0 con trabajo en curso pasa a 9.0.0. La fixture se
 * arma con el ciclo real y deja cada dato como lo escribía 8.1.0: units
 * esperando el cierre, acceptance con runner aislado o con motivo de host, la
 * declaración `audit` del bloque, el runner habilitado en el config y lo que
 * escribían las propuestas, los recibos, las exenciones y el flash.
 */

const PLAN = "planeacion-81";
const DISENO = "diseno-81";

async function files(root, base) {
  const out = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[relative(root, path).replaceAll("\\", "/")] = await readFile(path, "utf8");
    }
  };
  await walk(join(root, base));
  return out;
}

const writeJson = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8"); };
const readJsonFile = async (path) => JSON.parse(await readFile(path, "utf8"));

async function rewriteUnit(root, id, change) {
  const location = (await unitLocations(root)).get(id) ?? (await archivedUnitLocations(root)).get(id);
  await writeJson(location.path, change(location.item));
}

/** Un evento del historial como lo escribía 8.1.0. */
async function historyEvent(root, id, event) {
  const path = unitFile(harnessPaths(root).workHistoryEvents, id);
  const history = (await exists(path)) ? await readJsonFile(path) : { schema_version: "1.0.0", work_item_id: id, counters: { cycles: 0, escalations: 0 }, events: [] };
  await writeJson(path, { ...history, events: [...history.events, { event_id: `${event.run_id}:${event.role}:${event.outcome}`, work_item_id: id,
    reason: "", evidence: [], cycle: 1, recorded_at: new Date().toISOString(), ...event }] });
}

async function proyecto810(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  const { initiative_id: codeInitiative } = await getWorkItem(root, UNIT);
  const placement = { initiativeId: codeInitiative, phase: "P-000", block: "B-000" };
  const code = (goal) => addAuthorizedWorkItem({ project: root, ...placement, goal, risk: "medium", kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La suite termina en verde"], tests: ["node --version"] });
  const aislada = (await code("Unit de código con la aceptación en el runner aislado")).id;
  const enHost = (await code("Unit de código cuya aceptación pedía el host con motivo")).id;
  await withClosedSibling(root, UNIT);

  // La unit de código: entregada, con un hallazgo directo abierto, y el PASS de 8.1.0 que la dejó esperando el cierre.
  await entregar(root);
  await createFinding({ project: root, id: UNIT, findingId: "DIRECTO-001", classification: "DIRECT-CANDIDATE",
    summary: "La entrega deja sin validar la entrada vacía", causality: "La función nueva no comprueba la longitud", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] });
  const runPath = unitFile(harnessPaths(root).codeRuns, UNIT);
  const run = await readJsonFile(runPath);
  await writeJson(runPath, { ...run, state: "COMPLETED", transitions: [...run.transitions, { from: "AUDITING", to: "COMPLETED", event: "audit-pass", actor: "aud-a", reason: "", at: new Date().toISOString() }] });
  await historyEvent(root, UNIT, { run_id: "code-run-auditor-1", role: "auditor", agent_id: "aud-a", outcome: "PASS", from: "AWAITING_AUDIT", to: "AWAITING_ORCHESTRATOR" });

  // Units generales: una cerrable, una sin candidato en AWAITING_AUDIT (#62), una L5 sin su security-adversary.
  const general = (goal, extra = {}) => addAuthorizedWorkItem({ project: root, initiativeId: PLAN,
    ...(extra.phase ? {} : { phaseTitle: "Planeación", phaseKind: "planeacion", blockTitle: "Decisiones" }), goal, kind: "general", assignedRole: "planner", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda decidido"], tests: ["node --version"], ...extra });
  const cerrable = (await general("Decidir el formato de los informes mensuales")).id;
  const sinCandidato = (await general("Decidir el proveedor de colas de mensajes", { phase: "P-000", block: "B-000" })).id;
  const sinSeguridad = (await general("Revisar la superficie de autenticación del portal", { phase: "P-000", block: "B-000", risk: "l5", writeSet: [],
    ...DISCOVERY_L5.security })).id;
  // Una del architect ya cerrada y archivada.
  const archivada = (await general("Decidir la política de retención de los registros", { phase: "P-000", block: "B-000" })).id;
  await updateWorkItem(root, archivada, { status: "DONE" });
  await archiveDoneWork({ project: root });
  // Una alta con candidato del product-designer y sin auditor.
  const diseno = (goal, placed = { phaseTitle: "Diseño", phaseKind: "diseno", blockTitle: "Pantallas" }) => addAuthorizedWorkItem({ project: root, initiativeId: DISENO, ...placed,
    goal, kind: "general", assignedRole: "product-designer", risk: "high", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda diseñado"], tests: ["node --version"] });
  const sinAuditor = (await diseno("Diseñar la pantalla de facturas vencidas")).id;
  await diseno("Diseñar la pantalla de facturas pagadas", { phase: "P-000", block: "B-000" });
  await historyEvent(root, sinAuditor, { run_id: "diseno-1", role: "product-designer", agent_id: "dis-a", outcome: "COMPLETED", from: "IN_PROGRESS", to: "AWAITING_AUDIT" });

  // Con todo creado por el ciclo de 9.0.0, cada unit queda como la dejaba 8.1.0.
  await rewriteUnit(root, UNIT, (item) => ({ ...item, status: "AWAITING_ORCHESTRATOR" }));
  await rewriteUnit(root, aislada, (item) => ({ ...item, code_unit: { ...item.code_unit, acceptance: { ...item.code_unit.acceptance, runner: "isolated" } } }));
  await rewriteUnit(root, enHost, (item) => ({ ...item, code_unit: { ...item.code_unit, acceptance: { ...item.code_unit.acceptance, runner: "host", host_reason: "Usa el Docker del host (#42)" } } }));
  await rewriteUnit(root, archivada, (item) => ({ ...item, assigned_role: "architect" }));
  await rewriteUnit(root, cerrable, (item) => ({ ...item, status: "AWAITING_ORCHESTRATOR" }));
  await rewriteUnit(root, sinCandidato, (item) => ({ ...item, status: "AWAITING_AUDIT" }));
  await rewriteUnit(root, sinSeguridad, (item) => ({ ...item, status: "AWAITING_ORCHESTRATOR" }));
  await rewriteUnit(root, sinAuditor, (item) => ({ ...item, status: "AWAITING_ORCHESTRATOR" }));

  // El bloque de código declaraba su auditoría, en el árbol activo y en el archivado.
  const work = harnessPaths(root).work;
  for (const scope of ["queue", "history"]) {
    const path = join(work, scope, codeInitiative, "initiative.json");
    const tree = await readJsonFile(path);
    await writeJson(path, { ...tree, phases: tree.phases.map((phase) => ({ ...phase, blocks: phase.blocks.map((block) => ({ ...block, audit: "block" })) })) });
  }

  // El config de 8.1.0: el runner habilitado con su imagen, sin modo.
  const configPath = join(root, ".Nilo", "config.json");
  const config = await readJsonFile(configPath);
  const { isolation: _isolation, ...execution } = config.execution;
  await writeJson(configPath, { ...config, execution: { ...execution, runners: { docker: { enabled: true, ...execution.runners.docker } } } });

  // Lo que escribían las vías retiradas.
  const runtime = harnessPaths(root).runtime;
  await writeJson(join(runtime, "execution", "proposals", "propuesta-1.json"), { proposal_id: "propuesta-1", operation: "unit-acceptance" });
  await writeJson(join(runtime, "execution", "approvals", "aprobacion-1.json"), { approval_id: "aprobacion-1", proposal_id: "propuesta-1" });
  await writeJson(join(runtime, "audits", "fixture", "U-000", "recibo-1.json"), { body: { verdict: "PASS" }, body_sha256: "a".repeat(64) });
  await writeJson(join(runtime, "proposals", "fixture__U-000-1.json"), { body: { work_item_id: UNIT }, body_sha256: "b".repeat(64) });
  await writeJson(join(runtime, "quality", "waivers", "exencion-8.json"), { waiver: { id: "exencion-8", issuer: "nilo-auditor-waiver", category: "e2e" } });
  await writeJson(join(runtime, "test-services", "leases", "lease-1.json"), { lease_id: "lease-1", service: "postgres" });
  await writeJson(join(root, ".Nilo", "sessions", "close-abc123-fixture__U-000-1.json"), { body: { session_id: "close-abc123", work_item_id: UNIT }, body_sha256: "c".repeat(64) });
  // La guía que instaló 8.1.0, gestionada por el manifest, y una del propietario con su propio nombre.
  const guide = "# Hueco de calidad\n\nEl circuito architect → propietario → registro.\n";
  await writeFile(join(root, ".Nilo", "guides", "quality-gap.md"), guide, "utf8");
  await writeFile(join(root, ".Nilo", "guides", "mis-notas.md"), "# Notas del propietario\n", "utf8");
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = await readJsonFile(manifestPath);
  await writeJson(manifestPath, { ...manifest, managed: [...manifest.managed, { path: ".Nilo/guides/quality-gap.md", sha256: sha256(Buffer.from(guide)), kind: "harness" }] });
  // La initiative de revisiones del flash, con sesiones y su unit esperando el cierre.
  const flash = join(work, "queue", "revisiones-flash");
  await writeJson(join(flash, "initiative.json"), { id: "revisiones-flash", title: "Revisiones flash", sequences: { phase: 1, session: 1, block: 1, unit: 1 },
    phases: [{ id: "P-000", kind: "verificacion", sessions: [{ id: "S-000", blocks: [{ id: "B-000", units: [{ id: "U-000", work_item_id: "revisiones-flash/U-000" }] }] }] }] });
  await writeJson(join(flash, "units", "revisiones-flash__U-000.json"), { ...(await unitLocations(root)).get(cerrable).item, id: "revisiones-flash/U-000", status: "AWAITING_ORCHESTRATOR",
    assigned_role: "auditor", goal: "Revisar el flash FL-001 desplegado" });
  // standing_approvals en el perfil del proyecto, que 9.0.0 conserva como campo reservado.
  const owner = join(root, ".Nilo", "OWNER.md");
  await writeFile(owner, (await readFile(owner, "utf8")).replace(/"git_account": null\n\}/, '"git_account": null,\n  "standing_approvals": []\n}'), "utf8");

  await withoutJournal(root);
  return { root, codeInitiative, ids: { aislada, enHost, archivada, cerrable, sinCandidato, sinSeguridad, sinAuditor } };
}

test("upgrade de 8.1.0: cada estado de 8.x va a donde lo deja 9.0.0, el runner al host con su imagen, y lo retirado se archiva sin perder un byte", async (t) => {
  const { root, codeInitiative, ids } = await proyecto810(t);
  await assert.rejects(listWorkItems(root), /AWAITING_ORCHESTRATOR/, "antes del upgrade, 8.1.0 no se lee");
  const watched = [".Nilo/work", ".Nilo/runtime", ".Nilo/sessions", ".Nilo/guides"];
  const before = Object.assign({}, ...await Promise.all(watched.map((base) => files(root, base))));
  before[".Nilo/config.json"] = await readFile(join(root, ".Nilo", "config.json"), "utf8");
  before[".Nilo/OWNER.md"] = await readFile(join(root, ".Nilo", "OWNER.md"), "utf8");

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);

  // Estados: la misma regla de DONE que cualquier vía.
  const states = Object.fromEntries(applied.unit_states.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.fromEntries(Object.entries(states).map(([id, entry]) => [id, [entry.from, entry.to]])), {
    [UNIT]: ["AWAITING_ORCHESTRATOR", "AWAITING_AUDIT"],
    [ids.cerrable]: ["AWAITING_ORCHESTRATOR", "DONE"],
    [ids.sinCandidato]: ["AWAITING_AUDIT", "DONE"],
    [ids.sinSeguridad]: ["AWAITING_ORCHESTRATOR", "BLOCKED"],
    [ids.sinAuditor]: ["AWAITING_ORCHESTRATOR", "AWAITING_AUDIT"],
  });
  assert.match(states[UNIT].reason, /DONE-OPEN-FINDING/);
  assert.match(states[ids.sinSeguridad].reason, /DONE-REQUIRED-ROLE-MISSING.*security-adversary/);
  const items = Object.fromEntries((await listWorkItems(root)).map((item) => [item.id, item]));
  assert.equal(items[UNIT].status, "AWAITING_AUDIT");
  assert.equal(items[ids.sinSeguridad].status, "BLOCKED");
  assert.equal(items[ids.sinAuditor].status, "AWAITING_AUDIT");
  for (const id of [ids.cerrable, ids.sinCandidato]) assert.equal((await getWorkItem(root, id)).item.status, "DONE", `${id} cerrada y archivada`);
  // El run vuelve a la auditoría de su bloque, que verifica el hallazgo: si siguiera COMPLETED, al reclamar la llevaría a DONE.
  const run = await readCodeRun(root, UNIT);
  assert.equal(run.state, "AUDITING");
  assert.deepEqual([run.transitions.at(-1).from, run.transitions.at(-1).event], ["COMPLETED", "upgrade-9.0.0"]);

  // Acceptance sin lo que retira H1, y la archivada del architect se lee con su sucesor.
  assert.equal(Object.hasOwn(items[ids.aislada].code_unit.acceptance, "runner"), false);
  assert.equal(items[ids.enHost].code_unit.acceptance.runner, "host");
  assert.equal(Object.hasOwn(items[ids.enHost].code_unit.acceptance, "host_reason"), false);
  assert.equal((await getWorkItem(root, ids.archivada)).item.assigned_role, "planner");

  // El bloque pierde la declaración, en los dos árboles.
  for (const scope of ["queue", "history"]) {
    const tree = await readJsonFile(join(harnessPaths(root).work, scope, codeInitiative, "initiative.json"));
    assert.equal(tree.phases.flatMap((phase) => phase.blocks).some((block) => Object.hasOwn(block, "audit")), false, scope);
  }

  // El runner al host, con la imagen conservada como opción.
  const execution = (await readJsonFile(join(root, ".Nilo", "config.json"))).execution;
  assert.equal(execution.isolation, "host");
  assert.equal(Object.hasOwn(execution.runners.docker, "enabled"), false);
  assert.equal(execution.runners.docker.image, `nilo-test@sha256:${"f".repeat(64)}`);
  assert.deepEqual(applied.isolation, { mode: "host", image: execution.runners.docker.image });

  // Lo retirado, en legacy-9 con sus bytes, y fuera de su sitio.
  const archivedPaths = [".Nilo/runtime/execution/proposals/propuesta-1.json", ".Nilo/runtime/execution/approvals/aprobacion-1.json",
    ".Nilo/runtime/audits/fixture/U-000/recibo-1.json", ".Nilo/runtime/proposals/fixture__U-000-1.json", ".Nilo/runtime/quality/waivers/exencion-8.json",
    ".Nilo/runtime/test-services/leases/lease-1.json", ".Nilo/sessions/close-abc123-fixture__U-000-1.json", ".Nilo/guides/quality-gap.md",
    ".Nilo/work/queue/revisiones-flash/initiative.json", ".Nilo/work/queue/revisiones-flash/units/revisiones-flash__U-000.json"];
  assert.deepEqual([...applied.legacy_archive].sort(), [...archivedPaths].sort());
  for (const path of archivedPaths) {
    assert.equal(await exists(join(root, path)), false, `${path} sale de su sitio`);
    assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-9", path.slice(".Nilo/".length)), "utf8"), before[path], `${path} se archiva tal cual`);
  }
  for (const directory of [".Nilo/work/queue/revisiones-flash", ".Nilo/runtime/audits", ".Nilo/runtime/quality/waivers", ".Nilo/runtime/test-services"]) {
    assert.equal(await exists(join(root, directory)), false, `${directory} se retira vacío`);
  }
  assert.equal(await readFile(join(root, ".Nilo", "guides", "mis-notas.md"), "utf8"), "# Notas del propietario\n", "la guía del propietario no se toca");
  assert.equal((await readJsonFile(join(root, ".Nilo", "manifest.json"))).managed.some((entry) => entry.path === ".Nilo/guides/quality-gap.md"), false);
  assert.match(await readFile(join(root, ".Nilo", "OWNER.md"), "utf8"), /"standing_approvals": \[\]/);

  // El proyecto se lee y se trabaja.
  // Lo que validate sigue diciendo no es de la migración: el hallazgo abierto es el estado real de la unit (lo
  // verifica su auditoría), la delegación del conductor no tiene sesión, y con trabajo en paralelo hay más de
  // una unit activa.
  const unrelated = [/DIRECTO-001: DIRECT-CANDIDATE permanece OPEN/, /^agent-runtime: delegacion-developer-.*sesión inexistente/, /^current-cardinality:/];
  const health = await validateProject(root);
  assert.deepEqual(health.errors.filter((error) => !unrelated.some((pattern) => pattern.test(error))), []);
  const next = await nextAction({ project: root });
  assert.ok(next.in_flight.some((entry) => entry.unit === UNIT && entry.status === "AWAITING_AUDIT"), "la unit de código espera la auditoría de su bloque");
  assert.doesNotMatch(JSON.stringify(next), /revisiones-flash|AWAITING_ORCHESTRATOR/);

  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  const restored = Object.assign({}, ...await Promise.all(watched.map((base) => files(root, base))));
  restored[".Nilo/config.json"] = await readFile(join(root, ".Nilo", "config.json"), "utf8");
  restored[".Nilo/OWNER.md"] = await readFile(join(root, ".Nilo", "OWNER.md"), "utf8");
  // Fuera del backup sólo queda lo del upgrade: su registro de la integración, que deshace agents:integration --remove.
  for (const [path, content] of Object.entries(before)) {
    if (path !== ".Nilo/runtime/agents/integration.json") assert.equal(restored[path], content, `rollback: ${path}`);
  }
  const added = Object.keys(restored).filter((path) => !(path in before) && !path.startsWith(".Nilo/runtime/upgrades/"));
  // Las vistas derivadas (el índice y la fuente del relevo) se regeneran; nada más queda que no estuviera.
  assert.deepEqual(added.filter((path) => !/^\.Nilo\/(work\/(index|snapshot)|runtime\/handoff-source)\.json$/.test(path)), [], "el rollback no deja copias archivadas");
});

test("upgrade conserva el modo docker que el propietario ya eligió", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-docker-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.isolation.mode, "docker");
  assert.equal((await readJsonFile(join(root, ".Nilo", "config.json"))).execution.isolation, "docker");
});
