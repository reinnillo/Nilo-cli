import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { askOwnerDecision, resolveOwnerDecision } from "#work/owner-decision";
import { prepareClose } from "#governance/close";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const PREGUNTA = "¿El criterio 4 se cubre en esta unit o lo asume la unit de migración?";
const DECISION = "Lo asume la unit de migración; aquí el criterio 4 queda fuera de alcance";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-owner-decision-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Owner decision" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DECISION", goal: "Unit parada esperando una decision del propietario",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("la espera la declara quien tiene el claim, y queda escrita en la unit", async (t) => {
  const data = await fixture("declarar"); t.after(data.cleanup);
  // Quien espera no es siempre el orquestador: aquí lo declara el rol que
  // tiene el trabajo en la mano.
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-DECISION", owner: "dev-1", role: "developer", ttlSeconds: 300 });

  const parada = await askOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: claim.claim_id, owner: "dev-1", question: PREGUNTA });
  assert.equal(parada.awaiting_owner.question, PREGUNTA);
  assert.equal(parada.awaiting_owner.asked_by, "developer");

  // Dos veces no: la pregunta abierta es una, y repetirla es lo que hace que el
  // propietario deje de leerlas.
  await assert.rejects(() => askOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: claim.claim_id, owner: "dev-1", question: "¿Y esta otra cosa también la decides?" }),
  /OWNER-DECISION-ALREADY-OPEN/);
});

// Congelar el reloj de un trabajo ajeno sería una forma barata de bloquearlo.
test("no puede declarar la espera quien no tiene el claim", async (t) => {
  const data = await fixture("sin-claim"); t.after(data.cleanup);
  await assert.rejects(() => askOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: "inventado", owner: "otro", question: PREGUNTA }), /OWNER-DECISION-CLAIM-REQUIRED/);

  const claim = await claimWorkItem({ project: data.root, id: "UNIT-DECISION", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  await assert.rejects(() => askOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: claim.claim_id, owner: "otro", question: PREGUNTA }), /OWNER-DECISION-CLAIM-MISMATCH/);
});

test("la decisión se registra con su pregunta y reanuda el trabajo", async (t) => {
  const data = await fixture("resolver"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-DECISION", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  await askOwnerDecision({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "dev-1", question: PREGUNTA });

  const resuelta = await resolveOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: claim.claim_id, owner: "dev-1", decision: DECISION });
  assert.equal(resuelta.awaiting_owner, null);
  assert.equal(resuelta.owner_decisions.length, 1);
  assert.equal(resuelta.owner_decisions[0].question, PREGUNTA);
  assert.equal(resuelta.owner_decisions[0].decision, DECISION);
  assert.ok(resuelta.owner_decisions[0].decided_at);

  await assert.rejects(() => resolveOwnerDecision({ project: data.root, id: "UNIT-DECISION",
    claimId: claim.claim_id, owner: "dev-1", decision: DECISION }), /OWNER-DECISION-NOT-OPEN/);
});

// Cerrar con una pregunta abierta es cerrar por encima de una decisión que el
// propietario no ha tomado.
test("no se cierra una unit con una decisión del propietario pendiente", async (t) => {
  const data = await fixture("cierre-bloqueado"); t.after(data.cleanup);
  await updateWorkItem(data.root, "UNIT-DECISION", { status: "AWAITING_ORCHESTRATOR" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-DECISION", owner: "owner", role: "orchestrator", ttlSeconds: 300 });
  await askOwnerDecision({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "owner", question: PREGUNTA });

  await assert.rejects(() => prepareClose({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "owner" }),
    /CLOSE-OWNER-DECISION-PENDING/);

  await resolveOwnerDecision({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "owner", decision: DECISION });
  const preparado = await prepareClose({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "owner" });
  assert.ok(preparado.path, "resuelta la decisión, el cierre vuelve a estar disponible");
  await releaseClaim({ project: data.root, id: "UNIT-DECISION", claimId: claim.claim_id, owner: "owner" });
  assert.equal((await getWorkItem(data.root, "UNIT-DECISION")).item.owner_decisions.length, 1);
});
