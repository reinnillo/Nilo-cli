import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "#agents/agents";
import { claimWorkItem } from "#work/claims";
import { nextAction } from "#work/next";
import { assignStream, generateWorkIndex } from "#work/work-plan";
import { absenceReport } from "#agents/relay";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { safeSessionName } from "#core/session-key";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-posicion-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Posicion" }));
  return { parent, root: await resolveProject(created) };
}

const INITIATIVE = "creacion-componente-btnSubmint";
const unit = (goal) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'] });
const PHASE = (title) => ({ phaseTitle: title, phaseKind: "planeacion", blockTitle: "Bloque" });

/** Una initiative de 2 fases, 3 bloques y 4 units. */
async function tree(root) {
  const first = await addAuthorizedWorkItem({ project: root, ...unit("primera"), ...PHASE("Análisis") });
  await addAuthorizedWorkItem({ project: root, ...unit("segunda"), phase: "P-000", block: "B-000" });
  await addAuthorizedWorkItem({ project: root, ...unit("tercera"), phase: "P-000", blockTitle: "Otro bloque" });
  await addAuthorizedWorkItem({ project: root, ...unit("cuarta"), ...PHASE("Análisis posterior") });
  return first;
}

function runContextHook(root, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

test("next.active dice la posición completa de la unit, el tamaño de su initiative y con quién está", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await tree(root);
  await assignStream({ project: root, stream: "pedido", title: "Pedido del botón", initiatives: [INITIATIVE] });
  const idle = (await nextAction({ project: root })).active;
  assert.equal(idle.unit_id, first.id);
  assert.deepEqual(idle.placement, { initiative: INITIATIVE, phase: "P-000", block: "B-000", unit: "U-000" });
  assert.deepEqual(idle.initiative_size, { phases: 2, blocks: 3, units: 4 });
  assert.equal(idle.actor_role, "orchestrator", "sin delegación ni claim, la unit está con quien tiene la sesión");
  assert.equal(idle.stream.title, "Pedido del botón");
  assert.equal((await absenceReport({ project: root })).active.stream.id, "pedido");
  assert.equal((await generateWorkIndex(root)).initiatives[INITIATIVE].stream_title, "Pedido del botón");

  // Una unit de planificación la trabaja la sesión (P3, 20.0.0): no se delega, y su claim la deja con el orchestrator.
  await claimWorkItem({ project: root, id: first.id, owner: "orchestrator", role: "orchestrator", ttlSeconds: 60 });
  assert.equal((await nextAction({ project: root })).active.actor_role, "orchestrator");
});

test("el hook de contexto deja la posición, el tamaño y el rol en su caché", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await tree(root);
  const run = await runContextHook(root, { hook_event_name: "SessionStart", session_id: "sesion-hook", cwd: root, source: "startup" });
  assert.equal(run.error, null);
  const cache = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "context", `hook-${safeSessionName("sesion-hook")}.json`), "utf8"));
  assert.equal(cache.unit, first.id);
  assert.deepEqual(cache.placement, { initiative: INITIATIVE, phase: "P-000", block: "B-000", unit: "U-000" });
  assert.deepEqual(cache.initiative_size, { phases: 2, blocks: 3, units: 4 });
  assert.equal(cache.actor_role, "orchestrator");
});
