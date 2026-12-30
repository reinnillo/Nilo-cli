import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { allLiveSubagents, liveSubagents, liveSubagentsPath, trackSubagent } from "#runtime/live-subagents";
import { safeSessionName } from "#agents/session-context";
import { relayPaths } from "#agents/relay-state";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { paintStatusline } from "#agents/statusline";
import { projectView } from "#view/project-view";
import { agentRuntimeDoctor } from "#agents/agents";

test("reanudar y compactar no borran subagentes que siguen vivos", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-agents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = (hook_event_name, extra = {}) => ({ session_id: "SESSION-ONE", hook_event_name, ...extra });
  await trackSubagent({ project: root, input: input("SessionStart", { source: "startup" }) });
  await Promise.all(["agent-a", "agent-b"].map((agent_id) => trackSubagent({ project: root,
    input: input("SubagentStart", { agent_id, agent_type: "developer" }) })));
  for (const source of ["resume", "compact", "clear"]) {
    await trackSubagent({ project: root, input: input("SessionStart", { source }) });
    assert.deepEqual((await liveSubagents(root, "SESSION-ONE")).agents.map((entry) => entry.agent_id).sort(), ["agent-a", "agent-b"]);
  }
  await trackSubagent({ project: root, input: input("SubagentStop", { agent_id: "agent-a", agent_type: "developer" }) });
  assert.deepEqual((await liveSubagents(root, "SESSION-ONE")).agents.map((entry) => entry.agent_id), ["agent-b"]);
});

test("upgrade migra sólo registros históricos cuya identidad consta en el archivo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const directory = join(root, ".Nilo", "runtime", "context");
  await mkdir(directory, { recursive: true });
  const old = join(directory, "agents-session_a.json");
  const unknown = join(directory, "agents-sin-identidad.json");
  const historical = { session_id: "session/a", agents: [{ agent_id: "a", agent_type: "developer" }] };
  await writeFile(old, JSON.stringify(historical));
  await writeFile(unknown, JSON.stringify({ agents: [{ agent_id: "desconocido" }] }));
  await applyUpgrade({ project: root, apply: true });
  assert.deepEqual(JSON.parse(await readFile(liveSubagentsPath(root, "session/a"), "utf8")), historical);
  await assert.rejects(readFile(old), { code: "ENOENT" });
  assert.match(await readFile(unknown, "utf8"), /desconocido/);
});

test("un registro ilegible no se interpreta como lista vacía ni se sobrescribe", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await trackSubagent({ project: root, input: { session_id: "SESSION-TWO", hook_event_name: "SessionStart", source: "startup" } });
  const path = liveSubagentsPath(root, "SESSION-TWO");
  await writeFile(path, "{");
  await assert.rejects(trackSubagent({ project: root, input: { session_id: "SESSION-TWO", hook_event_name: "SubagentStart", agent_id: "agent-a" } }), /JSON|position|property/i);
  await writeFile(path, JSON.stringify({ session_id: "OTRA", agents: [{ agent_id: "ajeno" }] }));
  await assert.rejects(liveSubagents(root, "SESSION-TWO"), /identidad/i);
  await assert.rejects(trackSubagent({ project: root, input: { session_id: "SESSION-TWO", hook_event_name: "SubagentStop", agent_id: "ajeno" } }), /identidad/i);
});

test("upgrade rechaza registros históricos que colisionan con el destino sin modificar ninguno", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-conflict-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const directory = join(root, ".Nilo", "runtime", "context");
  await mkdir(directory, { recursive: true });
  const old = join(directory, "agents-session_a.json");
  const destination = liveSubagentsPath(root, "session/a");
  const before = JSON.stringify({ session_id: "session/a", agents: [{ agent_id: "old" }] });
  const current = JSON.stringify({ session_id: "session/a", agents: [{ agent_id: "current" }] });
  await writeFile(old, before);
  await writeFile(destination, current);
  await assert.rejects(applyUpgrade({ project: root, apply: true }), /SESSION-MIGRATION-CONFLICT/);
  assert.equal(await readFile(old, "utf8"), before);
  assert.equal(await readFile(destination, "utf8"), current);
});

test("upgrade desde 12 archiva el contexto retirado y conserva la identidad de los agentes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-from12-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.product = { name: manifest.product.name, version: "12.2.1" }; // como lo escribía 12.x: sin línea
  await writeFile(manifestPath, JSON.stringify(manifest));
  const directory = join(root, ".Nilo", "runtime", "context");
  await mkdir(directory, { recursive: true });
  const content = JSON.stringify({ session_id: "session/a", agents: [{ agent_id: "old" }] });
  await writeFile(join(directory, "agents-session_a.json"), content);
  await writeFile(join(directory, "CONTEXT.md"), "contexto histórico");
  await applyUpgrade({ project: root, apply: true });
  assert.equal(await readFile(liveSubagentsPath(root, "session/a"), "utf8"), content);
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-13", "runtime", "context", "CONTEXT.md"), "utf8"), "contexto histórico");
});

test("los registros antiguos no desaparecen silenciosamente de las vistas antes de migrarse", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, ".Nilo", "runtime", "context");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "agents-session_a.json");
  const content = JSON.stringify({ session_id: "session/a", agents: [{ agent_id: "old" }] });
  await writeFile(path, content);
  // Las vistas no presentan la lista como completa: nombran lo pendiente de revisar.
  assert.deepEqual(await liveSubagents(root, "session/a"), { agents: [], pending_review: [".Nilo/runtime/context/agents-session_a.json"] });
  assert.deepEqual(await allLiveSubagents(root), { agents: [], pending_review: [".Nilo/runtime/context/agents-session_a.json"] });
  // Una sesión cuyo nombre antiguo no coincide no se marca por un registro ajeno.
  assert.deepEqual((await liveSubagents(root, "otra-sesion")).pending_review, []);
  // Escribir junto al registro antiguo partiría el estado de la sesión: se rechaza y el archivo queda intacto.
  await assert.rejects(trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: "session/a", agent_id: "new" } }), /SESSION-REGISTRY-MIGRATION/);
  assert.equal(await readFile(path, "utf8"), content);
});

test("la statusline y la vista del proyecto señalan el registro antiguo en vez de pintar una lista vacía", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-views-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const directory = join(root, ".Nilo", "runtime", "context");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "agents-session_a.json"), JSON.stringify({ agents: [{ agent_id: "sin-identidad" }] }));
  const painted = await paintStatusline({ root, input: { session_id: "session/a" }, env: { NO_COLOR: "1" } });
  assert.match(painted, /registro por revisar/);
  const view = await projectView(root);
  assert.deepEqual(view.now.live_pending_review, [".Nilo/runtime/context/agents-session_a.json"]);
  assert.deepEqual(view.agents.pending_review, [".Nilo/runtime/context/agents-session_a.json"]);
});

test("identificadores distintos no comparten registro aunque su versión saneada coincida", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-live-collision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [session_id, agent_id] of [["session/a", "agent-a"], ["session?a", "agent-b"]]) {
    await trackSubagent({ project: root, input: { session_id, agent_id, hook_event_name: "SubagentStart" } });
  }
  assert.notEqual(safeSessionName("session/a"), safeSessionName("session?a"));
  assert.notEqual(safeSessionName("x".repeat(101) + "a"), safeSessionName("x".repeat(101) + "b"));
  assert.notEqual(relayPaths(root).progress("session/a"), relayPaths(root).progress("session?a"));
  assert.deepEqual((await liveSubagents(root, "session/a")).agents.map((entry) => entry.agent_id), ["agent-a"]);
  assert.deepEqual((await liveSubagents(root, "session?a")).agents.map((entry) => entry.agent_id), ["agent-b"]);
});

test("agents:doctor declara por proveedor qué garantías de identidad y ciclo tienen hook y cuáles no existen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-guarantees-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const { guarantees } = await agentRuntimeDoctor(root);
  const names = (list) => list.map((entry) => entry.guarantee).sort();
  // Lo que Codex no recibe no se le atribuye (C3 y C4, 21.0.0).
  // Desde 22.8.0 (K2) Codex recibe el gate de escritura y la guarda de Git en su PreToolUse (la identidad del run sale de su entorno).
  // Desde 1.8.6 (HK1), también el estado al abrir, tras compactar y en cada mensaje, y (HK2) los agentes que abre Codex.
  // Desde 1.8.6 (CD2) su PreToolUse completa también las credenciales, y PermissionRequest no deja preguntar dos veces lo mismo.
  // Desde 1.7.3 (MC3) los dos saben que la sesión del propietario se quedó sin cupo.
  // Desde 1.8.2 (ME5) los dos reciben las páginas del manual al ejecutar una orden o tocar un fichero.
  // Desde 1.3.0 (RS1) también el PostToolUse que liga el claim de un subagente a su agent_id: el gate lo exige.
  assert.deepEqual(names(guarantees.codex.hook_installed), ["autonomy", "claim", "context", "credentials", "git", "limit", "manual", "session", "subagent", "usage", "write"]);
  assert.deepEqual(names(guarantees.codex.unsupported), ["memory"]);
  assert.deepEqual(names(guarantees.claude.hook_installed), ["autonomy", "claim", "context", "credentials", "git", "limit", "manual", "memory", "session", "subagent", "usage", "write"]);
  assert.deepEqual(guarantees.claude.unsupported, []);
  // Los eventos del host que Nilo no usa se nombran, con la versión contra la que se contrastaron.
  assert.equal(guarantees.codex.host_events.verified, "0.159.0");
  assert.deepEqual(guarantees.codex.host_events.used.sort(), ["PermissionRequest", "PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"],
    "SessionEnd suelta el mando (U4, 22.4.1); PreToolUse protege el run de un rol (K2, 22.8.0); PostToolUse liga el claim (RS1, 1.3.0)");
  for (const event of ["PreCompact", "PostCompact", "Interrupt"]) assert.ok(guarantees.codex.host_events.unused.includes(event), event);
  assert.match(guarantees.claude.note, /no prueba que el host lo ejecute/);
});
