import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { createDelegation, roleMatrixDoctor, startAgentSession } from "#agents/agents";
import { RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT, ROLE_IDS } from "#agents/roles";
import { roleBrief } from "#agents/briefs";
import { claimWorkItem } from "#work/claims";
import { recordHistory } from "#work/history";
import { recordDecision } from "#work/role-decision";
import { getWorkItem } from "#work/work-items";
import { unitLocations } from "#work/unit-storage";
import { decisionPolicy, recoveryFor } from "#execution/failure-taxonomy";
import { PHASE_KINDS } from "#work/phase-kinds";
import { exists } from "#core/paths";
import { addAuthorizedWorkItem, withoutJournal } from "./support/planning.mjs";

// P1 (9.0.0): el architect se funde en el planner. La invariante es la de todo
// rol retirado: ninguna entrada que recibe un rol lo acepta para trabajo nuevo,
// y todas dicen a quién va ese trabajo; la evidencia pasada se sigue leyendo y
// `upgrade` deja el proyecto sin rastro operativo del rol.

async function fixture(name) {
  const root = await mkdtemp(join(tmpdir(), `nilo-role-retirement-${name}-`));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Role retirement" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-R", goal: "Unit para probar los roles retirados", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const retired = (role) => new RegExp(`ROLE-RETIRED: ${role} .*${RETIRED_ROLE_REPLACEMENT[role]}`);

// 13.0.0: el skill-curator sale con el registro de skills, y su trabajo iba al planner.
// 20.0.0 (P3): el planner sale, y su trabajo y el de los que lo sucedían van al orchestrator.
for (const role of ["architect", "skill-curator", "plan-maintainer", "planner"]) {
  test(`el ${role} es un rol retirado, sucedido por el orchestrator, y no queda en el catálogo ni en las fases`, () => {
    assert.equal(ROLE_IDS.includes(role), false);
    assert.ok(RETIRED_ROLE_IDS.includes(role));
    assert.equal(RETIRED_ROLE_REPLACEMENT[role], "orchestrator");
    for (const [kind, { roles }] of Object.entries(PHASE_KINDS)) assert.equal(roles.includes(role), false, kind);
  });
}

test("toda entrada que recibe un rol rechaza cada rol retirado y nombra a su sucesor", async (t) => {
  const data = await fixture("entradas"); t.after(data.cleanup);
  const session = await startAgentSession({ project: data.root, provider: "claude", supportsSubagents: true });
  for (const role of RETIRED_ROLE_IDS) {
    await assert.rejects(createDelegation({ project: data.root, sessionId: session.session_id, id: "UNIT-R", role, agentId: "a1",
      objective: "trabajo de un rol que ya no existe" }), retired(role), `delegation:add ${role}`);
    await assert.rejects(claimWorkItem({ project: data.root, id: "UNIT-R", owner: "a1", role, ttlSeconds: 60 }), retired(role), `claim ${role}`);
    await assert.rejects(recordHistory({ project: data.root, id: "UNIT-R", role, outcome: "COMPLETED", runId: `r-${role}`, agentId: "a1",
      reason: "entrega", evidence: [] }), retired(role), `history:record ${role}`);
    await assert.rejects(recordDecision({ project: data.root, id: "UNIT-R", role, agentId: "a1", delegationId: "d1",
      decision: "una decisión con motivo suficiente" }), retired(role), `decision:record ${role}`);
    await assert.rejects(roleBrief({ project: data.root, role, id: "UNIT-R" }), retired(role), `brief ${role}`);
    await assert.rejects(addAuthorizedWorkItem({ project: data.root, id: `UNIT-${role.toUpperCase()}`, goal: "Unit asignada a un rol retirado",
      risk: "medium", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["npm test"], assignedRole: role }), retired(role), `work:add ${role}`);
    // En una fase tipada nueva, la fase la valida antes que el rol: también dice el sucesor.
    await assert.rejects(addAuthorizedWorkItem({ project: data.root, initiativeId: "tipada", id: `UNIT-T-${role.toUpperCase()}`,
      goal: "Unit de un rol retirado en una fase tipada", kind: "general", risk: "low", assignedRole: role,
      readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["npm test"],
      phaseTitle: "Diseño", phaseKind: "diseno", phaseDeliverable: "El diseño decidido", phaseExitCriteria: "Sus units en DONE",
      blockTitle: "Bloque", blockScope: ["docs/**"] }), retired(role), `work:add ${role} en fase tipada`);
  }
});

// Desde 20.0.0 (P1) las decide la sesión del orchestrator: también las persistidas con el actor del architect (8.x) o del planner (9.x a 19.x).
test("una escalación de arquitectura la decide la sesión, también la persistida con la ruta del architect o el actor del planner", () => {
  const recovery = recoveryFor({ class: "ARCHITECTURAL_CONFLICT" }, { round: 1, maxRounds: 3 });
  assert.equal(recovery.actor, "orchestrator");
  assert.deepEqual(decisionPolicy(recovery), { route: "architecture-decision", role: "orchestrator" });
  // Escrita por 8.x y por 9.x-19.x: se lee igual sin reescribir el run.
  assert.deepEqual(decisionPolicy({ ...recovery, route: "architect-decision", actor: "architect" }), { route: "architecture-decision", role: "orchestrator" });
  assert.deepEqual(decisionPolicy({ ...recovery, actor: "planner" }), { route: "architecture-decision", role: "orchestrator" });
});

test("upgrade reasigna al orchestrator, quita el prompt y el perfil generado del architect y conserva el perfil ajeno", async (t) => {
  const data = await fixture("upgrade"); t.after(data.cleanup);
  const location = (await unitLocations(data.root)).get("UNIT-R");
  const unitPath = join(data.root, ".Nilo", "work", location.relative_path);
  await writeFile(unitPath, JSON.stringify({ ...JSON.parse(await readFile(unitPath, "utf8")), assigned_role: "architect" }, null, 2));
  const prompt = join(data.root, ".Nilo", "prompts", "architect.md");
  await writeFile(prompt, "# Architect\n");
  const agents = join(data.root, ".claude", "agents");
  // init instala los perfiles nativos (M3, 14.0.0).
  const generated = join(agents, "nilo-architect.md");
  // El perfil generado por una versión que todavía tenía el rol: misma marca.
  await writeFile(generated, (await readFile(join(agents, "nilo-auditor.md"), "utf8")).replaceAll("auditor", "architect"));
  // Un proyecto con el rol architect es anterior a 10.0.0 y no tiene diario del almacén (I1).
  await withoutJournal(data.root);

  await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await getWorkItem(data.root, "UNIT-R")).item.assigned_role, "orchestrator");
  assert.equal(await exists(prompt), false, "el prompt del rol retirado sale");
  assert.equal(await exists(generated), false, "el perfil que generó Nilo sale");
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);

  // Uno con el mismo nombre y sin la marca de Nilo lo escribió el propietario: no se toca.
  await mkdir(agents, { recursive: true });
  await writeFile(generated, "---\nname: nilo-architect\n---\nMío.\n");
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await readFile(generated, "utf8"), "---\nname: nilo-architect\n---\nMío.\n");
});

// 14.0.0 (R1, R3): el product-designer pasa al agente UI/UX y el security-adversary
// al hack. upgrade reasigna sus units y retira su prompt y el perfil nativo que generó Nilo.
for (const [role, successor] of [["product-designer", "ui-ux"], ["security-adversary", "hack"]]) {
  test(`upgrade reasigna las units del ${role} al ${successor} y retira su prompt y su perfil generado`, async (t) => {
    const data = await fixture(role); t.after(data.cleanup);
    assert.equal(RETIRED_ROLE_REPLACEMENT[role], successor);
    assert.ok(ROLE_IDS.includes(successor));
    const location = (await unitLocations(data.root)).get("UNIT-R");
    const unitPath = join(data.root, ".Nilo", "work", location.relative_path);
    await writeFile(unitPath, JSON.stringify({ ...JSON.parse(await readFile(unitPath, "utf8")), assigned_role: role }, null, 2));
    const prompt = join(data.root, ".Nilo", "prompts", `${role}.md`);
    await writeFile(prompt, `# ${role}\n`);
    const agents = join(data.root, ".claude", "agents");
    const generated = join(agents, `nilo-${role}.md`);
    await writeFile(generated, (await readFile(join(agents, "nilo-auditor.md"), "utf8")).replaceAll("auditor", role));
    await withoutJournal(data.root);

    await applyUpgrade({ project: data.root, apply: true });
    assert.equal((await getWorkItem(data.root, "UNIT-R")).item.assigned_role, successor);
    assert.equal(await exists(prompt), false, "el prompt del rol retirado sale");
    assert.equal(await exists(generated), false, "el perfil que generó Nilo sale");
    assert.ok(await exists(join(agents, `nilo-${successor}.md`)), "el sucesor tiene su perfil nativo");
    assert.equal((await roleMatrixDoctor(data.root)).ok, true);
    await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-R", owner: "x", role, ttlSeconds: 60 }), retired(role));
  });
}

// P3 (20.0.0): upgrade lleva al orchestrator las units del planner, que las trabaja en su sesión sin delegarlas,
// y retira el prompt del planner y el perfil nativo que generó Nilo. El orchestrator no tiene perfil nativo.
test("upgrade reasigna las units del planner al orchestrator y retira su prompt y su perfil generado", async (t) => {
  const data = await fixture("planner"); t.after(data.cleanup);
  const location = (await unitLocations(data.root)).get("UNIT-R");
  const unitPath = join(data.root, ".Nilo", "work", location.relative_path);
  await writeFile(unitPath, JSON.stringify({ ...JSON.parse(await readFile(unitPath, "utf8")), assigned_role: "planner" }, null, 2));
  const prompt = join(data.root, ".Nilo", "prompts", "planner.md");
  await writeFile(prompt, "# Planner\n");
  const agents = join(data.root, ".claude", "agents");
  assert.equal(await exists(join(agents, "nilo-planner.md")), false, "init ya no instala el perfil del planner");
  const generated = join(agents, "nilo-planner.md");
  await writeFile(generated, (await readFile(join(agents, "nilo-auditor.md"), "utf8")).replaceAll("auditor", "planner"));
  await withoutJournal(data.root);

  await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await getWorkItem(data.root, "UNIT-R")).item.assigned_role, "orchestrator");
  assert.equal(await exists(prompt), false, "el prompt del planner sale");
  assert.equal(await exists(generated), false, "el perfil que generó Nilo sale");
  assert.equal(await exists(join(agents, "nilo-orchestrator.md")), false, "el orchestrator no se delega: no tiene perfil nativo");
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-R", owner: "x", role: "planner", ttlSeconds: 60 }), retired("planner"));
});
