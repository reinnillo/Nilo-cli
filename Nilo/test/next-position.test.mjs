import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "#agents/agents";
import { createMcpServer, handleMcpMessage } from "#agents/mcp-server";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-posicion-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Posicion" }));
  return { parent, root: await resolveProject(created) };
}

const INITIATIVE = "creacion-componente-btnSubmint";
const unit = (goal) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "planner", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'] });
const PHASE = (title) => ({ phaseTitle: title, phaseKind: "analisis", sessionTitle: "Sesión", blockTitle: "Bloque" });

/** Una initiative de 2 fases, 2 sesiones, 3 bloques y 4 units. */
async function tree(root) {
  const first = await addAuthorizedWorkItem({ project: root, ...unit("primera"), ...PHASE("Análisis") });
  await addAuthorizedWorkItem({ project: root, ...unit("segunda"), phase: "P-000", session: "S-000", block: "B-000" });
  await addAuthorizedWorkItem({ project: root, ...unit("tercera"), phase: "P-000", session: "S-000", blockTitle: "Otro bloque" });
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
  const idle = (await nextAction({ project: root })).active;
  assert.equal(idle.unit_id, first.id);
  assert.deepEqual(idle.placement, { initiative: INITIATIVE, phase: "P-000", session: "S-000", block: "B-000", unit: "U-000" });
  assert.deepEqual(idle.initiative_size, { phases: 2, sessions: 2, blocks: 3, units: 4 });
  assert.equal(idle.actor_role, "orchestrator", "sin delegación ni claim, la unit está con quien tiene la sesión");

  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-posicion", supportsSubagents: true });
  await createDelegation({ project: root, sessionId: session.session_id, id: first.id, role: "planner", agentId: "planner-1",
    objective: "Planificar la primera unit del componente", skillDecision: { mode: "none", reason: "No requiere capacidad adicional." } });
  assert.equal((await nextAction({ project: root })).active.actor_role, "planner");
});

test("el hook de contexto deja la posición, el tamaño y el rol en su caché, y la herramienta context del MCP los devuelve", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await tree(root);
  const run = await runContextHook(root, { hook_event_name: "SessionStart", session_id: "sesion-hook", cwd: root, source: "startup" });
  assert.equal(run.error, null);
  const cache = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "context", "hook-sesion-hook.json"), "utf8"));
  assert.equal(cache.unit, first.id);
  assert.deepEqual(cache.placement, { initiative: INITIATIVE, phase: "P-000", session: "S-000", block: "B-000", unit: "U-000" });
  assert.deepEqual(cache.initiative_size, { phases: 2, sessions: 2, blocks: 3, units: 4 });
  assert.equal(cache.actor_role, "orchestrator");

  const reply = await handleMcpMessage(createMcpServer(root), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context", arguments: {} } });
  const context = reply.result.structuredContent;
  assert.match(reply.result.content[0].text,
    /unit creacion-componente-btnSubmint\/U-000 en P-000\/S-000\/B-000\/U-000 con orchestrator · initiative creacion-componente-btnSubmint: 2 phases, 2 sessions, 3 blocks, 4 units/);
  assert.equal(context.unit_id, first.id);
  assert.deepEqual(context.placement, cache.placement);
  assert.deepEqual(context.initiative_size, cache.initiative_size);
  assert.equal(context.actor_role, "orchestrator");
});
