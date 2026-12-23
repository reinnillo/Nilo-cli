import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { startAgentSession, createDelegation } from "./support/simulated-delegation.mjs";
import { addWorkItem, updateWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { removeWorkUnit } from "#work/work-remove";
import { writeWorkPlan } from "#work/work-plan";
import { declareQuestions } from "#work/human-gate";
import { validateProject } from "#validation/validate";

// P1 (20.0.0): planifica la sesión del orchestrator, y sólo ella. Hasta 19.x el
// planner (claim de contexto y delegación) escribía los árboles y la sesión sólo
// la unit de un pedido suelto. La invariante: toda escritura de planificación
// acepta la sesión sobre cualquier initiative y rechaza las credenciales del
// planner antes de leer nada.

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-planning-authority-")); const root = join(parent, "project");
  await mkdir(root); await applyInstallPlan(await buildInstallPlan({ project: root, name: "Authority" }));
  await startAgentSession({ project: root, provider: "codex", sessionId: "planning-session" });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const SESSION = { sessionId: "planning-session" };
/** Una unit que abre su fase abre su initiative, y la declara (19.0.0); una que referencia una fase existente va en una initiative que ya existe. */
const opening = (initiative) => ({ initiativePurpose: `Resolver el problema de ${initiative}`, initiativeRelease: `${initiative} publicada sola`,
  stream: { id: initiative, title: `Pedido ${initiative}` } });
function unit(data, overrides = {}) {
  const initiativeId = overrides.initiativeId ?? "init-a";
  return { project: data.root, goal: "Revisar una entrega verificable y acotada", kind: "general", assignedRole: "auditor", deliverable: "report", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Resultado disponible"], tests: ["node --test"], initiativeId,
    ...(overrides.phase === undefined ? opening(initiativeId) : {}),
    phaseTitle: "Verificación", phaseKind: "verificacion", phaseDeliverable: "La revisión de la iniciativa", phaseExitCriteria: "La revisión está entregada",
    blockTitle: "Bloque A", blockScope: ["docs/**", ".Nilo/docs/**"], ...SESSION, ...overrides };
}
/** Otra unit en un nodo existente de su initiative. */
const inBlock = (data, block, overrides = {}) => unit(data, { goal: "Revisar la segunda entrega verificable del bloque", phase: "P-000", block,
  phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined,
  ...(block === undefined ? { blockTitle: "Bloque B", blockScope: ["docs/**"] } : {}), ...overrides });

const treeOf = async (root, id) => JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", id, "initiative.json"), "utf8"));
const bare = ({ $schema, schema_version: version, ...tree }) => tree;
const planOf = (...initiatives) => ({ $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives });
const QUESTION = { header: "Alcance", question: "¿Publicamos la revisión completa?", kind: "decision",
  options: [{ label: "Sí", description: "Se publica entera" }, { label: "No", description: "Se espera" }], recommended: "Sí" };

test("la sesión planifica un árbol entero: varias units por bloque, varios bloques, árbol escrito y Human-Gate", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const first = await addWorkItem(unit(data));
  assert.deepEqual(first.created_by, { agent_id: "orchestrator", session_id: "planning-session", planning_context: "init-a" });
  // Hasta 19.x una segunda unit en el bloque o en la initiative era PLANNING-AUTHORITY-ORCHESTRATOR-BLOCK/SECOND.
  const second = await addWorkItem(inBlock(data, "B-000"));
  const third = await addWorkItem(inBlock(data, undefined));
  assert.deepEqual([second.id, third.id], ["init-a/U-001", "init-a/U-002"]);
  const plan = await writeWorkPlan({ project: data.root, plan: planOf({ ...bare(await treeOf(data.root, "init-a")), title: "Iniciativa A renombrada" }), ...SESSION });
  assert.equal(plan.initiatives[0].title, "Iniciativa A renombrada");
  const gate = await declareQuestions({ project: data.root, initiative: "init-a", questions: [QUESTION], ...SESSION });
  assert.equal(gate.added.length, 1);
});

test("la sesión cambia y retira cualquier unit, también la que escribió el planner antes de 20.0.0", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const own = await addWorkItem(unit(data));
  await addWorkItem(inBlock(data, "B-000"));
  // Una unit de 19.x: created_by nombra la delegación del planner.
  const legacy = await addWorkItem(inBlock(data, "B-000", { goal: "Revisar la entrega que planificó el planner" }));
  const path = join(data.root, legacy.path);
  const stored = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...stored, created_by: { agent_id: "planner-1", delegation_id: "d-planner", planning_context: "init-a" } }, null, 2));
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  const { adoptWorkStore } = await import("#work/store-journal");
  await adoptWorkStore(data.root);
  const changed = await updateWorkUnit({ project: data.root, id: legacy.id, spec: { goal: "Revisar la entrega del planner, ya ajustada" },
    reason: "El propietario precisó el pedido", ...SESSION });
  assert.deepEqual([changed.change.agent_id, changed.change.delegation_id, changed.change.session_id], ["orchestrator", null, "planning-session"]);
  const updated = await updateWorkItem(data.root, own.id, { goal: "Revisar la entrega propia, reescrita" }, SESSION);
  assert.equal(updated.goal, "Revisar la entrega propia, reescrita");
  const removed = await removeWorkUnit({ project: data.root, id: legacy.id, reason: "El propietario retiró ese pedido", ...SESSION });
  assert.deepEqual([removed.removal.agent_id, removed.removal.session_id, removed.removal.delegation_id], ["orchestrator", "planning-session", undefined]);
});

test("toda escritura de planificación rechaza las credenciales del planner y las de una sesión ajena, sin escribir ni sondear", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const own = await addWorkItem(unit(data));
  await addWorkItem(inBlock(data, "B-000"));
  const work = join(data.root, ".Nilo", "work");
  const snapshot = () => Promise.all(["work-plan.json", "index.json", "snapshot.json"].map(async (name) => readFile(join(work, name), "utf8").catch(() => null)));
  const before = await snapshot();
  const planner = { agentId: "planner-1", claimId: "c-1", delegationId: "d-1" };
  const writes = {
    "work:add": (who) => addWorkItem(unit(data, { initiativeId: "init-b", ...who })),
    "updateWorkItem": (who) => updateWorkItem(data.root, own.id, { goal: "Otro objetivo que nadie autorizó" }, who),
    "work:update": (who) => updateWorkUnit({ project: data.root, id: own.id, spec: { goal: "Otro objetivo que nadie autorizó" }, reason: "Intento sin autoridad", ...who }),
    "work:remove": (who) => removeWorkUnit({ project: data.root, id: own.id, reason: "Intento sin autoridad", ...who }),
    "work:plan:write": async (who) => writeWorkPlan({ project: data.root, plan: planOf(bare(await treeOf(data.root, "init-a"))), ...who }),
    "human-gate:add": (who) => declareQuestions({ project: data.root, initiative: "init-a", questions: [QUESTION], ...who }),
  };
  for (const [name, write] of Object.entries(writes)) {
    await assert.rejects(write(planner), /PLANNING-AUTHORITY-PLANNER-RETIRED|HUMAN-GATE-SESSION-ONLY/, `${name} con credenciales del planner`);
    await assert.rejects(write({ ...SESSION, planningContext: "init-a" }), /PLANNING-AUTHORITY-PLANNER-RETIRED/, `${name} con --planning-context`);
    await assert.rejects(write({ sessionId: "sesion-inventada" }), /PLANNING-AUTHORITY-SESSION-REQUIRED/, `${name} con una sesión ajena`);
  }
  // La identidad se rechaza antes de leer la unit: no se puede sondear si existe.
  await assert.rejects(updateWorkUnit({ project: data.root, id: "init-a/U-999", spec: { goal: "Objetivo de una unit inexistente" },
    reason: "Sondeo de una unit que no existe", sessionId: "sesion-inventada" }), /PLANNING-AUTHORITY-SESSION-REQUIRED/);
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(readFile(join(work, "queue", "init-b", "initiative.json")), /ENOENT/, "ningún rechazo escribe");
});

test("la CLI retira claim:planning y --planning-context con su sustituto", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /claim:planning|--planning-context CONTEXT/);
  for (const args of [["claim:planning", "--owner", "planner-1"], ["work:plan:write", "--plan", "plan.json", "--planning-context", "init-a"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /se retiró en 20\.0\.0: el planner se retiró: planifica la sesión del orchestrator con su --session-id/);
  }
});

// 7.1.0 (#79): la sesión ligada a una unit trabaja la initiative de su unit:
// otra unit de esa initiative se delega desde ella; una de otra, no.
test("una sesión ligada a una unit delega las de su initiative y no las de otra", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const first = await addWorkItem(unit(data));
  const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: "unit-session", workItemId: first.id });
  assert.equal(session.initiative_id, "init-a");
  const second = await addWorkItem(inBlock(data, "B-000"));
  const misma = await createDelegation({ project: data.root, sessionId: session.session_id, id: second.id, role: "auditor", agentId: "auditor-3",
    objective: "Revisar la segunda entrega del bloque" });
  assert.equal(misma.work_item_id, second.id);
  const ajena = await addWorkItem(unit(data, { initiativeId: "init-b" }));
  await assert.rejects(createDelegation({ project: data.root, sessionId: session.session_id, id: ajena.id, role: "auditor", agentId: "auditor-4",
    objective: "Revisar una unit de otra initiative" }), /DELEGATION-OUTSIDE-SESSION: init-b\/U-000 es de init-b y la sesión .* trabaja init-a/);
});

// Un claim de planificación (19.x) no apunta a una unit (`work_item_id: null`):
// validate lo lee sin tomarlo por huérfano, y sigue rechazando el de una unit inexistente.
test("validate acepta un claim de planificación que dejó 19.x y sigue rechazando el de una unit inexistente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const claimsDir = join(data.root, ".Nilo", "runtime", "claims");
  await mkdir(claimsDir, { recursive: true });
  const claim = { schema_version: "1.2.0", claim_id: "c-legacy", work_item_id: null, planning_context: "init-a", owner: "planner-1", role: "planner",
    write_set: [], acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  const claimPath = join(claimsDir, "planning-c-legacy.json");
  await writeFile(claimPath, JSON.stringify(claim), "utf8");
  const viva = await validateProject(data.root);
  assert.deepEqual(viva.errors.filter((error) => /^claim-/.test(error)), []);
  await writeFile(claimPath, JSON.stringify({ ...claim, work_item_id: "UNIT-FANTASMA", planning_context: undefined }), "utf8");
  const huerfana = await validateProject(data.root);
  assert.ok(huerfana.errors.some((error) => error.includes("claim-work-item") && error.includes("UNIT-FANTASMA")), huerfana.errors.join(" | "));
});

// I1 (20.0.0): lo que sabía el prompt del planner llega a la sesión como la guía
// `planning`, cuando `next` le da un paso de planificar, y no en su prompt.
test("el paso de planificar trae la guía planning, que tiene el árbol, el code_unit, el perfil y cómo decidir", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { asExistingInstallation } = await import("./support/planning.mjs");
  await asExistingInstallation(data.root);
  const { nextAction } = await import("#work/next");
  const { readGuide } = await import("#agents/guides");
  const step = (await nextAction({ project: data.root })).next;
  assert.match(step.command, /^nilo work:add --from PATH --session-id /);
  assert.equal(step.guide, "planning");
  const { content } = await readGuide({ project: data.root, topic: "planning" });
  for (const needle of [/Initiative → Phase → Block → Unit/, /`code_unit` completo/, /`execution_profile`/, /nilo decision:record/,
    /nilo code:block:accept/, /no hay planner/]) assert.match(content, needle);
  const prompt = await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8");
  assert.match(prompt, /guía `planning`/);
  assert.doesNotMatch(prompt, /lo planifica el planner|delega(?:r)? al planner/);
});

test("sin --session-id, el error nombra la sesión que abrió el hook y no planifica con ella (E3, 20.1.0)", async (t) => {
  const { sessionHook } = await import("#agents/agents");
  const { requirePlanningAuthority } = await import("#work/planning-authority");
  const parent = await mkdtemp(join(tmpdir(), "nilo-session-env-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Entorno" }));
  const root = await (await import("#core/paths")).resolveProject(created);
  const envFile = join(parent, "claude-env.sh");
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "sesion-hook-1" }, env: { CLAUDE_ENV_FILE: envFile } });
  assert.equal(await readFile(envFile, "utf8"), "export NILO_SESSION_ID=sesion-hook-1\n");
  // Sin CLAUDE_ENV_FILE (Codex, o un hook sin él) no se escribe nada y la sesión se abre igual.
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "sesion-hook-2" }, env: {} });

  // El entorno llega igual a la Bash de un subagente: sólo se nombra la sesión, la autoridad sigue en el flag.
  await assert.rejects(requirePlanningAuthority(root, { env: { NILO_SESSION_ID: "sesion-hook-1" } }),
    /PLANNING-AUTHORITY-SESSION-REQUIRED: falta --session-id.*El hook abrió la sesión sesion-hook-1: .*--session-id sesion-hook-1; un subagente no planifica/);
  for (const env of [{}, { NILO_SESSION_ID: "no-existe" }, { NILO_SESSION_ID: "rara; rm -rf" }]) {
    await assert.rejects(requirePlanningAuthority(root, { env }), (error) => /falta --session-id/.test(error.message) && !/El hook abrió/.test(error.message));
  }
  assert.equal((await requirePlanningAuthority(root, { sessionId: "sesion-hook-2", env: {} })).session.session_id, "sesion-hook-2");
});
