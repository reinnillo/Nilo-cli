import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { allLiveSubagents, liveSubagents, subagentRole, trackSubagent } from "#runtime/live-subagents";
import { handlerOf } from "./support/hook-entry.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-vivos-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vivos" }));
  return { root: await resolveProject(created), parent, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const SESSION = "sesion-principal";
const event = (root, hook_event_name, agent = {}) => trackSubagent({ project: root, input: { hook_event_name, session_id: SESSION, cwd: root, ...agent } });
const alive = async (root) => (await liveSubagents(root, SESSION)).agents.map((agent) => `${agent.agent_id}:${agent.role}`).sort();

function runHook(root, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-subagent-hook.mjs")], (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

test("el rol de un subagente sale de su tipo: nilo-<rol> es <rol>, cualquier otro se muestra tal cual", () => {
  assert.equal(subagentRole("nilo-developer"), "developer");
  assert.equal(subagentRole("nilo-hack"), "hack");
  assert.equal(subagentRole("Explore"), "Explore");
  assert.equal(subagentRole("nilo-"), "nilo-");
  assert.equal(subagentRole(""), null);
  assert.equal(subagentRole(undefined), null);
});

test("con tres subagentes que arrancan y terminan fuera de orden, el registro dice en cada momento los que siguen vivos", async (t) => {
  const data = await fixture("fuera-de-orden"); t.after(data.cleanup);
  const dev1 = { agent_id: "a-dev-1", agent_type: "nilo-developer", background: true };
  const dev2 = { agent_id: "a-dev-2", agent_type: "nilo-developer", background: true };
  const arch = { agent_id: "a-arch", agent_type: "nilo-architect", background: false };
  await event(data.root, "SubagentStart", dev1);
  await event(data.root, "SubagentStart", arch);
  assert.deepEqual(await alive(data.root), ["a-arch:architect", "a-dev-1:developer"]);
  await event(data.root, "SubagentStop", dev1);
  await event(data.root, "SubagentStart", dev2);
  assert.deepEqual(await alive(data.root), ["a-arch:architect", "a-dev-2:developer"]);
  // Un Stop de uno que no está (o repetido) no toca a los demás.
  await event(data.root, "SubagentStop", dev1);
  assert.deepEqual(await alive(data.root), ["a-arch:architect", "a-dev-2:developer"]);
  // Dos que terminan a la vez, cada uno en su proceso de hook: ninguno pisa al otro.
  const [first, second] = await Promise.all([event(data.root, "SubagentStop", arch), event(data.root, "SubagentStop", dev2)]);
  assert.equal(first.tracked && second.tracked, true);
  assert.deepEqual(await alive(data.root), []);
  const stored = (await liveSubagents(data.root, SESSION)).agents;
  assert.deepEqual(stored, []);
});

test("SessionStart conserva los agentes de su sesión y no toca los de otra", async (t) => {
  const data = await fixture("reinicio"); t.after(data.cleanup);
  await event(data.root, "SubagentStart", { agent_id: "a-1", agent_type: "nilo-auditor" });
  await trackSubagent({ project: data.root, input: { hook_event_name: "SubagentStart", session_id: "otra", cwd: data.root, agent_id: "a-2", agent_type: "Plan" } });
  await event(data.root, "SessionStart");
  assert.deepEqual(await alive(data.root), ["a-1:auditor"]);
  assert.deepEqual((await liveSubagents(data.root, "otra")).agents.map((agent) => agent.role), ["Plan"]);
});

test("un subagente cuyo transcript desapareció sin SubagentStop se marca caído, no se esconde", async (t) => {
  const data = await fixture("caido"); t.after(data.cleanup);
  const transcript = join(data.parent, "agente.jsonl");
  await writeFile(transcript, "{}\n");
  await event(data.root, "SubagentStart", { agent_id: "a-vivo", agent_type: "nilo-developer", agent_transcript_path: transcript });
  await event(data.root, "SubagentStart", { agent_id: "a-caido", agent_type: "nilo-auditor", agent_transcript_path: join(data.parent, "no-existe.jsonl") });
  const { agents } = await liveSubagents(data.root, SESSION);
  assert.deepEqual(agents.map((agent) => [agent.agent_id, agent.stale ?? false]), [["a-vivo", false], ["a-caido", true]]);
});

test("la integración registra SubagentStart, SubagentStop y SessionStart en el mismo hook, que nunca bloquea", async (t) => {
  const data = await fixture("hook"); t.after(data.cleanup);
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  for (const name of ["SubagentStart", "SubagentStop", "SessionStart"]) {
    assert.ok(settings.hooks[name].some((entry) => entry.hooks.some((hook) => /claude-subagent-hook\.mjs/.test(handlerOf(hook)))), name);
  }
  const started = await runHook(data.root, { hook_event_name: "SubagentStart", cwd: data.root, session_id: SESSION, agent_id: "a-hook", agent_type: "nilo-planner" });
  assert.equal(started.error, null);
  assert.equal(started.stdout, "");
  assert.deepEqual(await alive(data.root), ["a-hook:planner"]);
  await runHook(data.root, { hook_event_name: "SessionStart", cwd: data.root, session_id: SESSION, source: "clear" });
  assert.deepEqual(await alive(data.root), ["a-hook:planner"]);
  await runHook(data.root, { hook_event_name: "SubagentStop", cwd: data.root, session_id: SESSION, agent_id: "a-hook", agent_type: "nilo-planner" });
  assert.deepEqual(await alive(data.root), []);
});

test("allLiveSubagents junta los vivos de todas las sesiones, cada uno con la suya, y marca los caídos", async (t) => {
  const data = await fixture("todas"); t.after(data.cleanup);
  await event(data.root, "SubagentStart", { agent_id: "a-1", agent_type: "nilo-developer" });
  await trackSubagent({ project: data.root, input: { hook_event_name: "SubagentStart", session_id: "otra", cwd: data.root, agent_id: "a-2", agent_type: "nilo-auditor",
    agent_transcript_path: join(data.parent, "no-existe.jsonl") } });
  const { agents } = await allLiveSubagents(data.root);
  assert.deepEqual(agents.map((agent) => [agent.session_id, agent.agent_id, agent.role, agent.stale ?? false]).sort(),
    [["otra", "a-2", "auditor", true], [SESSION, "a-1", "developer", false]]);
});
