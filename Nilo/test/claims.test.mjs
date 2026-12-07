import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths } from "#core/paths";
import { claimWorkItem, listClaims, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-claims-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Claims" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function addDeveloperUnit(root, id, risk = "high") {
  await addAuthorizedWorkItem({ project: root, id, goal: "Probar claims", risk,
    readSet: ["src/**"], writeSet: [`src/${id}.mjs`], acceptance: ["ok"], tests: ["node --test"], assignedRole: "developer" });
}

async function awaitingAudit(root, id, owner = "developer-1") {
  const claim = await claimWorkItem({ project: root, id, owner, role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id, role: "developer", outcome: "COMPLETED", runId: `${id}-dev`, agentId: owner });
  await releaseClaim({ project: root, id, claimId: claim.claim_id, owner });
}

test("AWAITING_AUDIT admite sólo auditor independiente del último productor", async (t) => {
  const data = await fixture("independent-auditor"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001");
  await awaitingAudit(data.root, "CLAIM-001", "developer-1");

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "auditor", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-2", role: "developer", ttlSeconds: 60 }), /no puede reclamar/);
  const auditor = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
  await releaseClaim({ project: data.root, id: "CLAIM-001", claimId: auditor.claim_id, owner: "auditor-1" });
});

test("AWAITING_AUDIT falla cerrado sin productor y ante roles inválidos", async (t) => {
  const data = await fixture("closed-audit"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-002");
  await updateWorkItem(data.root, "CLAIM-002", { status: "AWAITING_AUDIT" });

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "auditor-1", role: "auditor", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "developer-1", role: "developer", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "x", role: "unknown", ttlSeconds: 60 }), /Rol desconocido/);
});

test("READY e IN_PROGRESS conservan assigned_role", async (t) => {
  const data = await fixture("assigned-role"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-003", "low");

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "auditor-1", role: "auditor", ttlSeconds: 60 }), /requiere rol developer/);
  const developer = await claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "developer-1", role: "developer", ttlSeconds: 60 });
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "planner-1", role: "orchestrator", ttlSeconds: 60 }), /requiere rol developer/);
  await releaseClaim({ project: data.root, id: "CLAIM-003", claimId: developer.claim_id, owner: "developer-1" });
});

test("un auditor asignado completa una unit general desde IN_PROGRESS (#82)", async (t) => {
  const data = await fixture("assigned-auditor"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "CLAIM-005", goal: "Verificar la evidencia de la migracion",
    kind: "general", risk: "docs", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La evidencia queda revisada"],
    tests: ["node --version"], assignedRole: "auditor" });

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-005", owner: "developer-1", role: "developer", ttlSeconds: 60 }), /requiere rol auditor/);
  const auditor = await claimWorkItem({ project: data.root, id: "CLAIM-005", owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "CLAIM-005", role: "auditor", outcome: "COMPLETED", runId: "audit-complete", agentId: "auditor-1" });
  assert.equal((await getWorkItem(data.root, "CLAIM-005")).item.status, "DONE");
  // Llegar a DONE suelta el claim: soltarlo después sólo confirma que ya estaba suelto.
  const released = await releaseClaim({ project: data.root, id: "CLAIM-005", claimId: auditor.claim_id, owner: "auditor-1" });
  assert.equal(released.already, true);
});

test("auditor recupera un code-run legado en AUDITING sin reabrir desarrollo", async (t) => {
  const data = await fixture("legacy-code-run"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-004");
  await updateWorkItem(data.root, "CLAIM-004", { status: "IN_PROGRESS" });
  const paths = harnessPaths(data.root);
  await mkdir(paths.codeRuns, { recursive: true });
  await writeFile(join(paths.codeRuns, "CLAIM-004.json"), JSON.stringify({
    unit_id: "CLAIM-004", state: "AUDITING", rounds: [{ developer: { agent_id: "developer-1" } }],
  }));

  const auditor = await claimWorkItem({ project: data.root, id: "CLAIM-004", owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
  assert.equal((await getWorkItem(data.root, "CLAIM-004")).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: data.root, id: "CLAIM-004", claimId: auditor.claim_id, owner: "auditor-1" });
});

test("release valida el id de work-item antes de revocar el claim", async (t) => {
  const data = await fixture("release-validation-before-mutation"); t.after(data.cleanup);
  const paths = harnessPaths(data.root);
  const id = "planning-no-es-un-work-item";
  const claimPath = join(paths.claims, `${id}.json`);
  const claim = {
    claim_id: "test-claim", work_item_id: id, owner: "planner", expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  await mkdir(paths.claims, { recursive: true });
  await writeFile(claimPath, JSON.stringify(claim));

  await assert.rejects(releaseClaim({ project: data.root, id, claimId: claim.claim_id, owner: claim.owner }), /id tiene formato inválido: .* \(esperado: referencia de unit <initiative>\/U-000/);
  await access(claimPath);
  assert.equal((await readdir(paths.recovery).catch(() => [])).some((name) => name.includes("-released.json")), false);
});

// El mensaje lo lee quien choca, no el titular: debe decir qué hacer y no
// filtrar el claim_id, que es la credencial con la que se suelta.
test("el conflicto de claims dice quién lo tiene y cómo soltarlo, sin revelar su claim_id", async (t) => {
  const data = await fixture("conflicto-de-claims"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "medium");
  const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer", ttlSeconds: 60 });
  const error = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-2", role: "developer", ttlSeconds: 60 })
    .then(() => null, (thrown) => thrown);
  assert.match(error.message, /Conflicto con claim activo de CLAIM-001 por developer-1 \(developer\)/);
  assert.match(error.message, /nilo release --id CLAIM-001 --claim-id UUID --owner developer-1/);
  assert.ok(!error.message.includes(claim.claim_id));
});

/** Un claim de planificación que dejó 19.x: desde 20.0.0 no se crean, pero uno vivo se lista y se suelta. */
async function legacyPlanningClaim(root, planningContext) {
  const claim = { schema_version: "1.2.0", claim_id: `c-${planningContext}`, work_item_id: null, planning_context: planningContext, owner: "planner",
    role: "planner", write_set: [], acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() };
  await mkdir(harnessPaths(root).claims, { recursive: true });
  await writeFile(join(harnessPaths(root).claims, `planning-${claim.claim_id}.json`), JSON.stringify(claim), "utf8");
  return claim;
}

test("release libera un claim de planificación de 19.x sin resolverlo como work-item", async (t) => {
  const data = await fixture("release-planning-claim"); t.after(data.cleanup);
  const claim = await legacyPlanningClaim(data.root, "PLANNING");
  const id = `planning-${claim.claim_id}`;

  const released = await releaseClaim({ project: data.root, id, claimId: claim.claim_id, owner: claim.owner });
  await assert.rejects(access(join(harnessPaths(data.root).claims, `${id}.json`)));
  await access(released.released_path);
});

test("claims expone y release acepta planning_context sin revelar su filename interno", async (t) => {
  const data = await fixture("release-planning-context"); t.after(data.cleanup);
  const claim = await legacyPlanningClaim(data.root, "INIT-RELEASE");
  assert.equal((await listClaims(data.root))[0].release_id, "INIT-RELEASE");
  const released = await releaseClaim({ project: data.root, id: "INIT-RELEASE", claimId: claim.claim_id, owner: claim.owner });
  await access(released.released_path);
});

// CL1 (1.4.1): mientras el ciclo de código está abierto manda el run, y la negativa sólo decía «desde READY». Un
// auditor chocaba con un bloque cuyo developer no había registrado la entrega sin saber por qué. La negativa da
// ahora la misma decisión que `next`: el estado del run, quién lo continúa y su comando.
test("CL1: la negativa a reclamar nombra el estado del run, quién lo continúa y su comando", async (t) => {
  const { proyecto, UNIT, agotarRondas, soltar } = await import("./support/code-cycle.mjs");
  const { startCodeRun, openDebuggingTask } = await import("#execution/code-run");
  const { claimBlock } = await import("#work/claims");
  const { blockOf } = await import("#work/blocks");
  const parent = await mkdtemp(join(tmpdir(), "nilo-claims-ciclo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));

  // DEVELOPING sin claim: el developer terminó sin registrar su entrega.
  const developing = await proyecto(parent, "developing");
  await startCodeRun({ project: developing, workItemId: UNIT });
  const block = (await blockOf(developing, UNIT)).ref;
  await assert.rejects(claimBlock({ project: developing, block, owner: "aud-1", role: "auditor", ttlSeconds: 60 }), (error) => {
    assert.match(error.message, /BLOCK-CLAIM-REFUSED/);
    assert.match(error.message, /recibió auditor; su ciclo de código está en DEVELOPING \(ronda 1\/\d+\) y lo continúa el developer/);
    assert.match(error.message, new RegExp(`nilo claim --id ${UNIT} --owner OWNER --role developer`));
    assert.match(error.message, /no hay claim vivo de developer/);
    return true;
  });

  // ESCALATED: agotó sus rondas; lo continúa el orchestrator abriendo la depuración.
  const escalated = await proyecto(parent, "escalated");
  assert.equal((await agotarRondas(escalated)).state, "ESCALATED");
  await soltar(escalated);
  await assert.rejects(claimWorkItem({ project: escalated, id: UNIT, owner: "dev-2", role: "developer", ttlSeconds: 60 }), (error) => {
    assert.match(error.message, /su ciclo de código está en ESCALATED \(ronda \d+\/\d+\) y lo continúa el orchestrator/);
    assert.match(error.message, new RegExp(`nilo code:run:debug:open --id ${UNIT}`));
    return true;
  });

  // DEBUGGING con la tarea abierta: lo continúa el debugger, que la reclama.
  await openDebuggingTask({ project: escalated, id: UNIT });
  await assert.rejects(claimWorkItem({ project: escalated, id: UNIT, owner: "dev-2", role: "developer", ttlSeconds: 60 }), (error) => {
    assert.match(error.message, /su ciclo de código está en DEBUGGING \(ronda \d+\/\d+\) y lo continúa el debugger/);
    assert.match(error.message, new RegExp(`nilo claim --id ${UNIT} --owner OWNER --role debugger`));
    return true;
  });
});
