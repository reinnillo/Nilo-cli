import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { addWorkItem, getWorkItem } from "../src/work-items.mjs";
import { claimWorkItem, heartbeatClaim, releaseClaim } from "../src/claims.mjs";
import { recordHistory } from "../src/history.mjs";
import { generateCurrent } from "../src/handoff.mjs";
import { createDelegation, completeDelegation, startAgentSession } from "../src/agents.mjs";

const noSkill = { mode: "none", reason: "La prueba no requiere una capability adicional." };

async function fixture(name, assignedRole = null) {
  const parent = await mkdtemp(join(tmpdir(), "harness-workflow-loop-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name }));
  await addWorkItem({ project: root, id: "LOOP-001", goal: "Probar el ciclo controlado de auditoría", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El flujo queda gobernado"], tests: ["node --test"], assignedRole });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function completeClaim(root, id, owner, role, outcome, runId) {
  const claim = await claimWorkItem({ project: root, id, owner, role, ttlSeconds: 60 });
  const result = await recordHistory({ project: root, id, role, outcome, runId, agentId: owner,
    claimId: claim.claim_id, claimGeneration: claim.generation });
  await releaseClaim({ project: root, id, claimId: claim.claim_id, owner, role, generation: claim.generation });
  return result;
}

test("delegation:add valida fase y no duplica una delegación DISPATCHED", async (t) => {
  const data = await fixture("delegation-phase"); t.after(data.cleanup);
  await startAgentSession({ project: data.root, provider: "codex", sessionId: "session-1", supportsSubagents: true, workItemId: "LOOP-001" });
  const delegation = await createDelegation({ project: data.root, sessionId: "session-1", id: "LOOP-001",
    role: "developer", agentId: "dev-1", objective: "Implementar el candidato de la unit", skillDecision: noSkill });
  await assert.rejects(() => createDelegation({ project: data.root, sessionId: "session-1", id: "LOOP-001",
    role: "developer", agentId: "dev-2", objective: "Duplicar el candidato de la unit", skillDecision: noSkill }), /DISPATCHED/);
  await assert.rejects(() => createDelegation({ project: data.root, sessionId: "session-1", id: "LOOP-001",
    role: "auditor", agentId: "aud-1", objective: "Auditar antes de que exista candidato", skillDecision: noSkill }), /no puede delegarse desde READY/);
  const claim = await claimWorkItem({ project: data.root, id: "LOOP-001", owner: "dev-1", role: "developer", ttlSeconds: 60 });
  const completed = await completeDelegation({ project: data.root, delegationId: delegation.delegation_id, outcome: "COMPLETED" });
  assert.equal(completed.status, "COMPLETED");
  await releaseClaim({ project: data.root, id: "LOOP-001", claimId: claim.claim_id, owner: "dev-1",
    role: "developer", generation: claim.generation });

  const assigned = await fixture("delegation-assigned-role", "product-designer"); t.after(assigned.cleanup);
  await startAgentSession({ project: assigned.root, provider: "codex", sessionId: "session-assigned",
    supportsSubagents: true, workItemId: "LOOP-001" });
  await assert.rejects(() => createDelegation({ project: assigned.root, sessionId: "session-assigned", id: "LOOP-001",
    role: "developer", agentId: "dev-wrong-role", objective: "Ignorar el rol asignado por la unit", skillDecision: noSkill }),
  /no puede delegarse desde READY/);
});

test("delegaciones obsoletas no reviven y las ligadas invalidan cambios de claim", async (t) => {
  const stale = await fixture("stale-delegation"); t.after(stale.cleanup);
  await startAgentSession({ project: stale.root, provider: "codex", sessionId: "session-stale",
    supportsSubagents: true, workItemId: "LOOP-001" });
  const delegation = await createDelegation({ project: stale.root, sessionId: "session-stale", id: "LOOP-001",
    role: "developer", agentId: "dev-stale", objective: "Implementar el candidato antes de cambiar la fase", skillDecision: noSkill });
  const claim = await claimWorkItem({ project: stale.root, id: "LOOP-001", owner: "dev-stale", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: stale.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "dev-stale", agentId: "dev-stale", claimId: claim.claim_id, claimGeneration: claim.generation });
  await releaseClaim({ project: stale.root, id: "LOOP-001", claimId: claim.claim_id, owner: "dev-stale",
    role: "developer", generation: claim.generation });
  const auditor = await claimWorkItem({ project: stale.root, id: "LOOP-001", owner: "aud-after", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: stale.root, id: "LOOP-001", role: "auditor", outcome: "FAIL",
    runId: "aud-after", agentId: "aud-after", claimId: auditor.claim_id, claimGeneration: auditor.generation });
  await releaseClaim({ project: stale.root, id: "LOOP-001", claimId: auditor.claim_id, owner: "aud-after",
    role: "auditor", generation: auditor.generation });
  await assert.rejects(() => completeDelegation({ project: stale.root, delegationId: delegation.delegation_id,
    outcome: "COMPLETED" }), /obsoleta por cambio de fase o historial/);
  const replacement = await createDelegation({ project: stale.root, sessionId: "session-stale", id: "LOOP-001",
    role: "developer", agentId: "dev-replacement", objective: "Reemplazar la delegación obsoleta del ciclo anterior", skillDecision: noSkill });
  assert.equal(replacement.status, "DISPATCHED");
  const invalidated = JSON.parse(await readFile(join(stale.root, ".harness", "runtime", "agents", "delegations",
    `${delegation.delegation_id}.json`), "utf8"));
  assert.equal(invalidated.status, "STALE");
  assert.equal(invalidated.invalidated_reason, "phase-claim-or-history-drift");

  const afterRelease = await fixture("delegation-after-release"); t.after(afterRelease.cleanup);
  await startAgentSession({ project: afterRelease.root, provider: "codex", sessionId: "session-after-release",
    supportsSubagents: true, workItemId: "LOOP-001" });
  const releasable = await createDelegation({ project: afterRelease.root, sessionId: "session-after-release", id: "LOOP-001",
    role: "developer", agentId: "dev-released", objective: "Completar la delegación después de liberar el claim", skillDecision: noSkill });
  const releasedClaim = await claimWorkItem({ project: afterRelease.root, id: "LOOP-001", owner: "dev-released", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: afterRelease.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "dev-released", agentId: "dev-released", claimId: releasedClaim.claim_id, claimGeneration: releasedClaim.generation });
  await releaseClaim({ project: afterRelease.root, id: "LOOP-001", claimId: releasedClaim.claim_id, owner: "dev-released",
    generation: releasedClaim.generation });
  assert.equal((await completeDelegation({ project: afterRelease.root, delegationId: releasable.delegation_id,
    outcome: "COMPLETED" })).status, "COMPLETED");

  const bound = await fixture("bound-delegation"); t.after(bound.cleanup);
  const boundClaim = await claimWorkItem({ project: bound.root, id: "LOOP-001", owner: "dev-bound", role: "developer", ttlSeconds: 60 });
  await startAgentSession({ project: bound.root, provider: "codex", sessionId: "session-bound",
    supportsSubagents: true, workItemId: "LOOP-001" });
  const boundDelegation = await createDelegation({ project: bound.root, sessionId: "session-bound", id: "LOOP-001",
    role: "developer", agentId: "dev-bound", objective: "Implementar con claim ligado a la delegación", skillDecision: noSkill });
  const renewed = await heartbeatClaim({ project: bound.root, id: "LOOP-001", claimId: boundClaim.claim_id,
    owner: "dev-bound", role: "developer", generation: boundClaim.generation, ttlSeconds: 60 });
  await assert.rejects(() => completeDelegation({ project: bound.root, delegationId: boundDelegation.delegation_id,
    outcome: "COMPLETED" }), /cambio de claim o generación/);
  await releaseClaim({ project: bound.root, id: "LOOP-001", claimId: renewed.claim_id, owner: "dev-bound",
    role: "developer", generation: renewed.generation });
});

test("una delegación abandonada sin historial no genera deadlock", async (t) => {
  const abandoned = await fixture("abandoned-delegation"); t.after(abandoned.cleanup);
  await startAgentSession({ project: abandoned.root, provider: "codex", sessionId: "session-abandoned",
    supportsSubagents: true, workItemId: "LOOP-001" });
  const delegation = await createDelegation({ project: abandoned.root, sessionId: "session-abandoned", id: "LOOP-001",
    role: "developer", agentId: "dev-abandoned", objective: "Implementar el candidato antes de desconectarse", skillDecision: noSkill });
  const claim = await claimWorkItem({ project: abandoned.root, id: "LOOP-001", owner: "dev-abandoned", role: "developer", ttlSeconds: 60 });
  // El agente se cae sin registrar historial: el claim se libera (o expira) pero
  // nunca hay un evento que mueva el cursor de fase, así que la delegación sigue
  // "vigente" a ojos de createDelegation salvo que completeDelegation la invalide.
  await releaseClaim({ project: abandoned.root, id: "LOOP-001", claimId: claim.claim_id, owner: "dev-abandoned",
    role: "developer", generation: claim.generation });
  await assert.rejects(() => createDelegation({ project: abandoned.root, sessionId: "session-abandoned", id: "LOOP-001",
    role: "developer", agentId: "dev-replacement", objective: "Reemplazar antes de intentar completar la anterior", skillDecision: noSkill }),
  /ya tiene una delegación DISPATCHED/);
  await assert.rejects(() => completeDelegation({ project: abandoned.root, delegationId: delegation.delegation_id,
    outcome: "COMPLETED" }), /no tiene claim vigente ni resultado ligado/);
  const invalidated = JSON.parse(await readFile(join(abandoned.root, ".harness", "runtime", "agents", "delegations",
    `${delegation.delegation_id}.json`), "utf8"));
  assert.equal(invalidated.status, "STALE");
  assert.equal(invalidated.invalidated_reason, "claim-abandoned-without-result");
  const replacement = await createDelegation({ project: abandoned.root, sessionId: "session-abandoned", id: "LOOP-001",
    role: "developer", agentId: "dev-replacement", objective: "Reemplazar la delegación abandonada", skillDecision: noSkill });
  assert.equal(replacement.status, "DISPATCHED");
});

test("claims rechazan identidad, rol, expiración y generación obsoleta", async (t) => {
  const data = await fixture("claim-guards"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "LOOP-001", owner: "dev-guard", role: "developer", ttlSeconds: 60 });
  await assert.rejects(() => heartbeatClaim({ project: data.root, id: "LOOP-001", claimId: claim.claim_id,
    owner: "dev-guard", role: "auditor", generation: claim.generation, ttlSeconds: 60 }), /CLAIM-ROLE-MISMATCH/);
  await assert.rejects(() => recordHistory({ project: data.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "wrong-identity", agentId: "dev-guard", claimId: "claim-ajeno", claimGeneration: claim.generation }), /IDENTITY-MISMATCH/);
  const renewed = await heartbeatClaim({ project: data.root, id: "LOOP-001", claimId: claim.claim_id,
    owner: "dev-guard", role: "developer", generation: claim.generation, ttlSeconds: 60 });
  await assert.rejects(() => recordHistory({ project: data.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "stale-generation", agentId: "dev-guard", claimId: renewed.claim_id, claimGeneration: claim.generation }), /GENERATION-STALE/);
  await assert.rejects(() => recordHistory({ project: data.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "missing-binding", agentId: "dev-guard" }), /claim-id/);
  const current = await recordHistory({ project: data.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "heartbeat-current", agentId: "dev-guard", claimId: renewed.claim_id, claimGeneration: renewed.generation });
  assert.equal(current.event.claim.generation, renewed.generation);
  await assert.rejects(() => releaseClaim({ project: data.root, id: "LOOP-001", claimId: renewed.claim_id,
    owner: "dev-guard" }), /CLAIM-GENERATION-REQUIRED/);
  await releaseClaim({ project: data.root, id: "LOOP-001", claimId: renewed.claim_id, owner: "dev-guard",
    generation: renewed.generation });

  const expired = await fixture("claim-expired"); t.after(expired.cleanup);
  const expiredClaim = await claimWorkItem({ project: expired.root, id: "LOOP-001", owner: "dev-expired", role: "developer", ttlSeconds: 60 });
  const claimPath = join(expired.root, ".harness", "runtime", "claims", "LOOP-001.json");
  await writeFile(claimPath, `${JSON.stringify({ ...expiredClaim, expires_at: new Date(Date.now() - 1_000).toISOString() }, null, 2)}\n`);
  await assert.rejects(() => recordHistory({ project: expired.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED",
    runId: "expired", agentId: "dev-expired", claimId: expiredClaim.claim_id, claimGeneration: expiredClaim.generation }), /expiro/);
});

test("tres FAIL forman el bucle, escalan al orchestrator y habilitan debugger sólo tras BLOCKED", async (t) => {
  const data = await fixture("three-failures"); t.after(data.cleanup);
  await startAgentSession({ project: data.root, provider: "codex", sessionId: "session-debugger",
    supportsSubagents: true, workItemId: "LOOP-001" });

  for (let cycle = 1; cycle <= 3; cycle += 1) {
    await completeClaim(data.root, "LOOP-001", `dev-${cycle}`, "developer", "COMPLETED", `dev-${cycle}`);
    assert.equal((await getWorkItem(data.root, "LOOP-001")).item.status, "AWAITING_AUDIT");
    const failed = await completeClaim(data.root, "LOOP-001", `aud-${cycle}`, "auditor", "FAIL", `audit-${cycle}`);
    assert.equal(failed.workflow.cycles, cycle);
    const item = (await getWorkItem(data.root, "LOOP-001")).item;
    assert.equal(item.workflow.next_role, cycle < 3 ? "developer" : "orchestrator");
    assert.equal(item.status, cycle < 3 ? "READY" : "AWAITING_ORCHESTRATOR");
  }

  const escalatedHandoff = await readFile(join(data.root, ".harness", "HANDOFF.md"), "utf8");
  assert.match(escalatedHandoff, /RESOLVED: false/);
  assert.match(escalatedHandoff, /NEXT_ROLE: orchestrator/);
  assert.match(escalatedHandoff, /CYCLES: 3/);

  await assert.rejects(() => claimWorkItem({ project: data.root, id: "LOOP-001", owner: "debugger-early", role: "debugger", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(() => createDelegation({ project: data.root, sessionId: "session-debugger", id: "LOOP-001",
    role: "debugger", agentId: "debugger-early", objective: "Diagnosticar antes de la decisión del orchestrator", skillDecision: noSkill }),
  /no puede delegarse desde AWAITING_ORCHESTRATOR/);
  await completeClaim(data.root, "LOOP-001", "orchestrator-1", "orchestrator", "BLOCKED", "orchestrator-escalation");
  let item = (await getWorkItem(data.root, "LOOP-001")).item;
  assert.equal(item.workflow.cycles, 3);
  assert.equal(item.workflow.debugger_enabled, true);
  assert.equal(item.workflow.next_role, "debugger");

  const debuggerDelegation = await createDelegation({ project: data.root, sessionId: "session-debugger", id: "LOOP-001",
    role: "debugger", agentId: "debugger-1", objective: "Diagnosticar después de la decisión del orchestrator", skillDecision: noSkill });
  const debuggerClaim = await claimWorkItem({ project: data.root, id: "LOOP-001", owner: "debugger-1", role: "debugger", ttlSeconds: 60 });
  assert.equal((await completeDelegation({ project: data.root, delegationId: debuggerDelegation.delegation_id,
    outcome: "COMPLETED" })).status, "COMPLETED");
  await recordHistory({ project: data.root, id: "LOOP-001", role: "debugger", outcome: "COMPLETED", runId: "debugger-1",
    agentId: "debugger-1", claimId: debuggerClaim.claim_id, claimGeneration: debuggerClaim.generation });
  await releaseClaim({ project: data.root, id: "LOOP-001", claimId: debuggerClaim.claim_id, owner: "debugger-1",
    generation: debuggerClaim.generation });
  item = (await getWorkItem(data.root, "LOOP-001")).item;
  assert.equal(item.status, "READY");
  assert.equal(item.workflow.cycles, 3);
  assert.equal(item.workflow.next_role, "developer");
  assert.equal(item.workflow.debugger_enabled, false);

  await completeClaim(data.root, "LOOP-001", "dev-4", "developer", "COMPLETED", "dev-4");
  await completeClaim(data.root, "LOOP-001", "aud-4", "auditor", "FAIL", "audit-4");
  await completeClaim(data.root, "LOOP-001", "orchestrator-2", "orchestrator", "BLOCKED", "orchestrator-replay");
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "LOOP-001", owner: "debugger-2",
    role: "debugger", ttlSeconds: 60 }), /no habilita debugger/);
  await assert.rejects(() => createDelegation({ project: data.root, sessionId: "session-debugger", id: "LOOP-001",
    role: "debugger", agentId: "debugger-2", objective: "Intentar repetir la escalación consumida", skillDecision: noSkill }),
  /no habilita debugger/);
});

test("el handoff expone sólo ciclos, resolución y próximo rol", async (t) => {
  const data = await fixture("handoff-summary"); t.after(data.cleanup);
  const developer = await claimWorkItem({ project: data.root, id: "LOOP-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "LOOP-001", role: "developer", outcome: "COMPLETED", runId: "dev",
    agentId: "dev", claimId: developer.claim_id, claimGeneration: developer.generation,
    reason: "RAW-DEVELOPER-REASON", evidence: ["RAW-DEVELOPER-EVIDENCE"] });
  await releaseClaim({ project: data.root, id: "LOOP-001", claimId: developer.claim_id, owner: "dev",
    role: "developer", generation: developer.generation });
  const auditor = await claimWorkItem({ project: data.root, id: "LOOP-001", owner: "aud", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "LOOP-001", role: "auditor", outcome: "PASS", runId: "audit-pass",
    agentId: "aud", claimId: auditor.claim_id, claimGeneration: auditor.generation,
    reason: "RAW-AUDITOR-REASON", evidence: ["RAW-AUDITOR-EVIDENCE"] });
  await releaseClaim({ project: data.root, id: "LOOP-001", claimId: auditor.claim_id, owner: "aud",
    role: "auditor", generation: auditor.generation });
  await generateCurrent(data.root);
  const handoff = await readFile(join(data.root, ".harness", "HANDOFF.md"), "utf8");
  assert.match(handoff, /CYCLES: 0/);
  assert.match(handoff, /RESOLVED: true/);
  assert.match(handoff, /NEXT_ROLE: orchestrator/);
  assert.doesNotMatch(handoff, /RAW-|reason|evidence|output|DEBUGGER_ENABLED|STATUS:|RISK:|Read-set|Write-set/i);
});
