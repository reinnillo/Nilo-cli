import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { release, tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { allLiveSubagents, delegationLife, liveSubagents, liveSubagentsPath, retireSubagents, subagentRole, trackSubagent } from "#runtime/live-subagents";
import { autonomyHook } from "#agents/relay";
import { endOwner, openOwner, readOwner } from "#core/process-owners";
import { pidSpace } from "#core/process-records";
import { processIdentity } from "#core/process-table";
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

/** Escribe el registro de una sesión con agentes como los guardaría su Nilo: `campos` por id. */
async function registrados(root, sessionId, campos) {
  const path = liveSubagentsPath(root, sessionId);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ session_id: sessionId, agents: Object.entries(campos).map(([agent_id, fields]) => ({ agent_id, agent_type: "nilo-developer", role: "developer",
    provider: "claude", account: "default", started_at: new Date(Date.now() - 60_000).toISOString(), ...fields })) }));
}
const estados = async (root) => (await allLiveSubagents(root)).agents.map((agent) => `${agent.agent_id}${agent.stale ? " sin señal" : ""}`).sort();
/** Un proceso que ya no existe: el pid de uno que terminó, y con otra identidad por si se reutiliza. */
async function muerto() {
  const child = execFile(process.execPath, ["-e", ""]);
  await new Promise((resolve) => { child.once("close", resolve); });
  return { pid: child.pid, identity: "otro-arranque" };
}
const yo = () => ({ pid: process.pid, identity: processIdentity(process.pid) });

test("UP1: un subagente vive si vive su sesión; con la duda sigue vivo, y el de un Nilo anterior queda sin señal", async (t) => {
  const data = await fixture("de-su-sesion"); t.after(data.cleanup);
  const space = pidSpace();
  const antes = new Date(Date.now() - 30 * 60 * 60_000).toISOString();
  await registrados(data.root, "con-programa", { "a-vivo": { host: yo(), space }, "a-horas": { host: yo(), space, started_at: antes }, "a-muerto": { host: await muerto(), space } });
  // Sin saber quién lo lleva: manda lo que la sesión dijo al terminar.
  for (const id of ["sigue", "terminada", "con-clear"]) await openOwner({ id, kind: "session", root: data.root, provider: "claude", host: null });
  for (const id of ["sigue", "terminada", "con-clear"]) await registrados(data.root, id, { [`a-${id}`]: { host: null, space } });
  await endOwner("terminada");
  await endOwner("con-clear", process.env, { programOpen: true });
  await registrados(data.root, "anterior", { "a-anterior": { transcript: null }, "a-de-antes-de-arrancar": { started_at: "2020-01-01T00:00:00.000Z" } });
  // En WSL sólo se sabe cuándo arrancó WSL, y el registro puede ser de una sesión de Windows: con la duda, sin señal.
  const wsl = /microsoft/i.test(release()) ? ["a-de-antes-de-arrancar sin señal"] : [];
  assert.deepEqual(await estados(data.root), ["a-anterior sin señal", "a-con-clear", ...wsl, "a-horas", "a-sigue", "a-vivo"]);
});

test("UP1: al abrir una sesión y al actualizar se retiran los que terminaron, y sólo ésos", async (t) => {
  const data = await fixture("retirados"); t.after(data.cleanup);
  const space = pidSpace();
  await registrados(data.root, "vieja", { "a-encargo-cerrado": {}, "a-sin-saber": {} });
  await registrados(data.root, "con-programa", { "a-muerto": { host: await muerto(), space }, "a-vivo": { host: yo(), space } });
  assert.equal(await retireSubagents(data.root, { closed: new Set(["a-encargo-cerrado", "a-vivo"]), platform: "linux" }), 2);
  assert.deepEqual(await estados(data.root), ["a-sin-saber sin señal", "a-vivo"], "un encargo cerrado no da por muerto al que sigue en marcha");
  assert.equal(await retireSubagents(data.root, { platform: "linux" }), 0);

  // Windows no dice quién abrió un proceso: si ninguno de los programas abiertos lo estaba cuando empezó, no hay quien lo lleve.
  await registrados(data.root, "de-windows", { "a-w": { host: null, space } });
  const abierto = (start, name = "claude.exe", argv = ["claude"]) => async () => [{ pid: 4, start, name, argv }];
  const retirar = (listing) => retireSubagents(data.root, { platform: "win32", listing });
  assert.equal(await retirar(abierto(Date.now() - 3_600_000)), 0);
  assert.equal(await retirar(abierto(Date.now() - 3_600_000, "node.exe", ["node", "C:\\npm\\@anthropic-ai\\claude-code\\cli.js"])), 0);
  assert.equal(await retirar(abierto(Date.now() + 3_600_000)), 1);
  assert.deepEqual(await estados(data.root), ["a-sin-saber sin señal", "a-vivo"]);
});

test("UP1: el fin de la sesión se lleva a sus subagentes; con /clear siguen, porque su programa sigue", async (t) => {
  const data = await fixture("fin-de-sesion"); t.after(data.cleanup);
  const fin = (reason) => autonomyHook({ project: data.root, input: { hook_event_name: "SessionEnd", session_id: SESSION, cwd: data.root, reason }, detach: async () => {} });
  await openOwner({ id: SESSION, kind: "session", root: data.root, provider: "claude", host: null });
  await event(data.root, "SubagentStart", { agent_id: "a-1", agent_type: "nilo-developer" });
  await fin("clear");
  assert.equal((await readOwner(SESSION)).program_open, true);
  assert.deepEqual(await alive(data.root), ["a-1:developer"]);
  await fin("prompt_input_exit");
  assert.deepEqual(JSON.parse(await readFile(liveSubagentsPath(data.root, SESSION), "utf8")).agents, []);
});

test("VA1: un encargo cuenta mientras su run, su subagente o su sesión den señal, y no por constar lanzado", async (t) => {
  const data = await fixture("encargos"); t.after(data.cleanup);
  const space = pidSpace();
  await registrados(data.root, "claude-abierta", { "a-vivo": { host: yo(), space } });
  await registrados(data.root, "claude-anterior", { "a-anterior": {} });
  await openOwner({ id: "claude-abierta", kind: "session", root: data.root, provider: "claude", host: yo() });
  for (const id of ["codex-abierta", "codex-sin-programa", "codex-terminada", "codex-con-clear"]) await openOwner({ id, kind: "session", root: data.root, provider: "codex", host: id === "codex-sin-programa" ? null : yo() });
  await openOwner({ id: "codex-muerta", kind: "session", root: data.root, provider: "codex", host: await muerto() });
  await endOwner("codex-terminada");
  await endOwner("codex-con-clear", process.env, { programOpen: true });
  const registry = await allLiveSubagents(data.root);
  const vida = (fields, cerrado = false) => delegationLife({ status: "DISPATCHED", work_item_id: "i/U-001", dispatched_at: new Date(Date.now() - 60_000).toISOString(), ...fields },
    { registry, runs: new Map([["run-vivo", {}]]), closed: async () => cerrado });
  for (const [quien, fields, esperado, cerrado] of [
    ["su run sigue", { external_run: "run-vivo", runtime_agent_id: "run-vivo" }, "live"],
    ["su run terminó", { external_run: "run-acabado", runtime_agent_id: "run-acabado", session_id: "claude-abierta" }, "ended"],
    ["su subagente está anunciado", { runtime_agent_id: "a-vivo", session_id: "claude-abierta" }, "live"],
    ["anunciado, aunque su trabajo se cerrara", { runtime_agent_id: "a-vivo", session_id: "claude-abierta" }, "live", true],
    ["de un Nilo que no guardaba quién lo llevaba", { runtime_agent_id: "a-anterior" }, "unknown"],
    ["Claude, que lo habría anunciado", { runtime_agent_id: "a-otro", session_id: "claude-abierta" }, "unknown"],
    ["Codex con su sesión abierta", { runtime_agent_id: "c-1", session_id: "codex-abierta" }, "live"],
    ["Codex, que sí lo anunció", { runtime_agent_id: "c-1", session_id: "codex-abierta", launch_evidence: { source: "host_hook" } }, "unknown"],
    ["Codex sin saber su programa", { runtime_agent_id: "c-1", session_id: "codex-sin-programa" }, "live"],
    ["Codex tras /clear", { runtime_agent_id: "c-1", session_id: "codex-con-clear" }, "live"],
    ["Codex que dijo que terminó", { runtime_agent_id: "c-1", session_id: "codex-terminada" }, "ended"],
    ["Codex que murió sin decirlo", { runtime_agent_id: "c-1", session_id: "codex-muerta" }, "ended"],
    ["relanzado en una sesión abierta", { dispatched_at: "2020-01-01T00:00:00.000Z", relaunched_at: new Date().toISOString(), session_id: "codex-sin-programa" }, "live"],
    ["una sesión que no consta", { runtime_agent_id: "c-1", session_id: "de-septiembre" }, "unknown"],
    ["una que no consta, con su trabajo cerrado", { runtime_agent_id: "c-1", session_id: "de-septiembre" }, "ended", true],
    ["su final está anotado", { agent_ended_at: new Date().toISOString(), session_id: "codex-abierta" }, "ended"],
    ["sin lanzar", { status: "PREPARED", session_id: "codex-abierta" }, "ended"],
  ]) assert.equal(await vida(fields, cerrado), esperado, quien);
  // Nadie sigue desde antes de que arrancara el equipo; en WSL no se sabe cuándo arrancó Windows.
  assert.equal(await vida({ dispatched_at: "2020-01-01T00:00:00.000Z", session_id: "de-septiembre" }), /microsoft/i.test(release()) ? "unknown" : "ended");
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

test("allLiveSubagents junta los vivos de todas las sesiones, cada uno con la suya", async (t) => {
  const data = await fixture("todas"); t.after(data.cleanup);
  await event(data.root, "SubagentStart", { agent_id: "a-1", agent_type: "nilo-developer" });
  await trackSubagent({ project: data.root, input: { hook_event_name: "SubagentStart", session_id: "otra", cwd: data.root, agent_id: "a-2", agent_type: "nilo-auditor" } });
  const { agents } = await allLiveSubagents(data.root);
  assert.deepEqual(agents.map((agent) => [agent.session_id, agent.agent_id, agent.role, agent.stale ?? false]).sort(),
    [["otra", "a-2", "auditor", false], [SESSION, "a-1", "developer", false]]);
});
