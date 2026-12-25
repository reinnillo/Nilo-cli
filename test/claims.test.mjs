import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths } from "#core/paths";
import { claimWorkItem, listClaims, recoverClaims, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { generateCurrent } from "#work/handoff";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { bindClaim, requireExecutionClaim } from "#work/claims";
import { readLiveClaims } from "#work/claim-liveness";
import { liveSubagentsPath, trackSubagent } from "#runtime/live-subagents";
import { newExternalRunId, writeExternalRun } from "#agents/external-runs";
import { unitFile } from "#work/unit-ref";
import { writeJsonAtomic } from "#core/json";
import { agentPaths, listDelegations } from "#agents/delegation-store";
import { nextAction } from "#work/next";
import { nextDecision, applyNextEffects } from "#work/next";
import { newBlockRunId, writeBlockRun } from "#work/block-runs";
import { releaseHolderClaims } from "#work/claims";
import { liveUnitClaims } from "#work/reservations";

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

test("CL1: el cierre de cada run de rol libera al titular y permite el siguiente intento", async (t) => {
  const data = await fixture("fin-del-titular"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "low");
  for (const status of ["BLOCKED", "COMPLETED", "EXHAUSTED", "FAILED", "INTERRUPTED"]) {
    const run_id = newExternalRunId();
    const run = { run_id, status: "RUNNING", started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
      role_run: { agent_id: "developer-1", delegation_id: "delegacion-prueba" } };
    await writeExternalRun(data.root, run);
    const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
    await writeJsonAtomic(join(agentPaths(data.root).delegations, "delegacion-prueba.json"), {
      delegation_id: "delegacion-prueba", agent_id: claim.owner, status: "DISPATCHED", work_item_id: "CLAIM-001", to_role: "developer",
    });
    await writeExternalRun(data.root, { ...run, status, finished_at: new Date().toISOString() });
    assert.deepEqual(await readLiveClaims(data.root), [], status);
    assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "READY", status);
    const [delegation] = await listDelegations(data.root);
    assert.equal(delegation.status, "DISPATCHED", "la ronda siguiente conserva la delegación");
    assert.ok(delegation.agent_ended_at, status);
    const next = await nextAction({ project: data.root });
    assert.match(JSON.stringify(next), /parad[ao]/, "next nombra el trabajo parado");
    const retry = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
    await writeExternalRun(data.root, { ...run, status, finished_at: new Date().toISOString(), announced_at: new Date().toISOString() });
    assert.equal((await readLiveClaims(data.root))[0].claim_id, retry.claim_id, "anunciar un final anterior no suelta el nuevo intento");
    await releaseClaim({ project: data.root, id: "CLAIM-001", claimId: retry.claim_id, owner: retry.owner });
  }
});

test("CL1: la vida del titular mantiene el claim después del TTL; al terminar su sesión deja de mantenerlo", async (t) => {
  const data = await fixture("titular-vivo"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "low");
  const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
  await bindClaim({ project: data.root, claimId: claim.claim_id, agentId: "host-1" });
  const expired = { ...claim, agent_id: "host-1", expires_at: new Date(Date.now() - 1000).toISOString() };
  await writeJsonAtomic(unitFile(harnessPaths(data.root).claims, "CLAIM-001"), expired);
  await trackSubagent({ project: data.root, input: { session_id: "sesion", agent_id: "host-1", hook_event_name: "SubagentStart" } });
  assert.equal((await listClaims(data.root)).length, 1);
  assert.equal((await readLiveClaims(data.root)).length, 1);
  await requireExecutionClaim(data.root, "CLAIM-001", { claimId: claim.claim_id, owner: claim.owner, role: claim.role });
  // La sesión muere de golpe: ningún SubagentStop, y lo que queda escrito es de un programa que ya no existe (UP1, 1.8.0).
  const registry = liveSubagentsPath(data.root, "sesion");
  const saved = JSON.parse(await readFile(registry, "utf8"));
  await writeJsonAtomic(registry, { ...saved, agents: [{ ...saved.agents[0], host: { pid: 2 ** 22 + 1, identity: null } }] });
  assert.equal((await recoverClaims(data.root)).length, 1);
  assert.equal((await listClaims(data.root)).length, 0);
  assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "READY");
});

test("CL1: un latido mantiene el claim vencido de rol o bloque y su cierre lo suelta", async (t) => {
  const data = await fixture("latidos-del-titular"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "low");
  for (const kind of ["rol", "bloque"]) {
    const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
    await writeJsonAtomic(unitFile(harnessPaths(data.root).claims, "CLAIM-001"), { ...claim, expires_at: new Date(0).toISOString() });
    const run = { run_id: kind === "rol" ? newExternalRunId() : newBlockRunId(), status: "RUNNING", started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(), claim_id: claim.claim_id, role_run: { agent_id: claim.owner } };
    const write = kind === "rol" ? writeExternalRun : writeBlockRun;
    await write(data.root, run);
    assert.equal((await readLiveClaims(data.root)).length, 1, kind);
    assert.equal((await liveUnitClaims(data.root)).length, 1, "el gate conserva la reserva");
    if (kind === "bloque") {
      assert.deepEqual(await releaseHolderClaims({ project: data.root, owners: [claim.owner], via: "subagent-stop" }), []);
    }
    await write(data.root, { ...run, status: "COMPLETED", finished_at: new Date().toISOString() });
    if (kind === "bloque") await releaseHolderClaims({ project: data.root, claimIds: [claim.claim_id], via: "block-run-closed" });
    await recoverClaims(data.root);
    assert.equal((await listClaims(data.root)).length, 0, kind);
    assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "READY", kind);
  }
});

test("CL1: next anuncia el vencimiento sin escribir y su efecto recupera la unit", async (t) => {
  const data = await fixture("aviso-de-vencimiento"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "low");
  const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
  await writeJsonAtomic(unitFile(harnessPaths(data.root).claims, "CLAIM-001"), { ...claim, expires_at: new Date(0).toISOString() });
  const { payload, effects } = await nextDecision({ project: data.root });
  assert.equal(payload.expired_claims[0].unit, "CLAIM-001");
  assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "IN_PROGRESS");
  await applyNextEffects(data.root, effects);
  assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "READY");
  assert.deepEqual(await listClaims(data.root), []);
});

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
    assert.match(error.message, /BLOCK-CLAIM-EMPTY/);
    assert.match(error.message, /sin entregar; su ciclo de código está en DEVELOPING \(ronda 1\/\d+\) y lo continúa el developer/);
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

/** Los bytes de todo `.Nilo/`: lo que una consulta no puede tocar. */
async function niloBytes(root) {
  const base = join(root, ".Nilo"); const bytes = {};
  for (const entry of (await readdir(base, { recursive: true, withFileTypes: true })).filter((file) => file.isFile())) {
    const path = join(entry.parentPath, entry.name);
    bytes[path] = await readFile(path, "utf8");
  }
  return bytes;
}

test("AL3: con un claim vencido, consultar lo nombra sin tocar nada; reclamar lo suelta y dice cuál", async (t) => {
  const data = await fixture("vencido-a-la-vista"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001", "low");
  await addDeveloperUnit(data.root, "CLAIM-002", "low");
  const claim = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" });
  const expiresAt = new Date(Date.now() - 1000).toISOString();
  await writeJsonAtomic(unitFile(harnessPaths(data.root).claims, "CLAIM-001"), { ...claim, expires_at: expiresAt });
  const nilo = (command) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), command, "--project", data.root], { encoding: "utf8" });
    return result.stdout;
  };
  await generateCurrent(data.root);
  const before = await niloBytes(data.root);
  for (const command of ["validate", "status", "claims"]) {
    const text = nilo(command);
    assert.deepEqual(await niloBytes(data.root), before, `${command} no cambia ningún byte`);
    for (const part of ["CLAIM-001", "developer-1", expiresAt]) assert.ok(text.includes(part), `${command}: ${part}`);
    if (command === "claims") assert.equal(JSON.parse(text)[0].expired, true);
    else assert.match(text, /claim-expired: .*CLAIM-001.*vuelve a READY/, command);
  }
  const other = await claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "developer-2", role: "developer" });
  assert.deepEqual(other.released_claims, [{ unit: "CLAIM-001", role: "developer", owner: "developer-1", expires_at: expiresAt, returns_to: "READY" }]);
  assert.equal((await getWorkItem(data.root, "CLAIM-001")).item.status, "READY");
  assert.equal("released_claims" in await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "developer" }), false, "sin nada que soltar, no aparece");
});
