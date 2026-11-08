import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { EXTERNAL_ACCESS, EXTERNAL_AGENTS, EXTERNAL_PROVIDERS, detectExternalAgent, externalInvocation, listExternalAgents } from "#agents/external-agents";
import { startAgentSession } from "#agents/agents";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { AUTHORIZE, answerQuestions, requireExternalConsent } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo external "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Un proyecto instalado con una initiative (`fixture`) y la sesión de orchestrator `S-1` del proveedor dado. */
async function externalProject(t, provider = "claude") {
  const directory = await scratch(t);
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "External" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "x@e.invalid"]); git(["config", "user.name", "X"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Pantalla de inicio con su imagen", risk: "medium",
    readSet: ["src/ui/**"], writeSet: ["src/ui/**"], acceptance: ["ok"], tests: ["node --version"] });
  await startAgentSession({ project: root, provider, sessionId: "S-1" });
  return { root, directory, ...(await fakeClis(directory, ["codex", "claude"])) };
}

test("external:list dice, con la sesión, cuál es su propio proveedor y, con la initiative, el permiso de cada uno", async (t) => {
  const data = await externalProject(t, "claude");
  await requireExternalConsent(data.root, "fixture", { provider: "codex", name: "Codex" }).catch(() => {});
  await answerQuestions(data.root, "fixture", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  await requireExternalConsent(data.root, "fixture", { provider: "gemini", name: "Gemini" }).catch(() => {});
  const listed = await listExternalAgents({ project: data.root, sessionId: "S-1", initiative: "fixture", env: data.env });
  assert.equal(listed.session_provider, "claude");
  assert.equal(listed.initiative_id, "fixture");
  const by = Object.fromEntries(listed.agents.map((agent) => [agent.provider, agent]));
  assert.deepEqual(Object.keys(by), EXTERNAL_PROVIDERS);
  assert.equal(by.claude.own_provider, true);
  assert.equal(by.codex.own_provider, false);
  assert.equal(by.codex.installed, true);
  assert.equal(by.gemini.installed, false);
  assert.deepEqual(by.codex.consent, { state: "granted", question_id: "Q-001" });
  assert.deepEqual(by.gemini.consent, { state: "pending", question_id: "Q-002" });
  assert.deepEqual(by.claude.consent, { state: "not_asked" });
  assert.deepEqual(by.codex.confinement, { read: "enforced", write: "enforced" });
  assert.match(by.codex.strengths, /imágenes/);
  // Sin sesión ni initiative, sólo lo observado.
  const bare = await listExternalAgents({ project: data.root, env: data.env });
  assert.equal(Object.hasOwn(bare.agents[0], "own_provider"), false);
  assert.equal(Object.hasOwn(bare.agents[0], "consent"), false);
  await assert.rejects(listExternalAgents({ project: data.root, sessionId: "S-x", env: data.env }), /EXTERNAL-SESSION-REQUIRED/);
});

test("una CLI instalada se observa con su versión; una ausente sale no instalada con el motivo", async (t) => {
  const directory = await scratch(t);
  const { env } = await fakeClis(directory, ["codex", "claude"]);
  assert.deepEqual(await detectExternalAgent("codex", { env }), { provider: "codex", installed: true, version: "codex-fake 9.9.9" });
  assert.deepEqual(await detectExternalAgent("claude", { env }), { provider: "claude", installed: true, version: "claude-fake 9.9.9" });
  const missing = await detectExternalAgent("gemini", { env });
  assert.equal(missing.installed, false);
  assert.equal(missing.version, null);
  assert.match(missing.reason, /gemini/);
  await assert.rejects(async () => detectExternalAgent("copilot", { env }), /EXTERNAL-AGENT-UNKNOWN/);
});

test("la invocación de cada proveedor por acceso sale del catálogo, con argumentos fijos y rutas relativas aunque el proyecto tenga espacios", async (t) => {
  const root = join(await scratch(t), "mi proyecto");
  const runDirectory = join(root, ".Nilo", "runtime", "external", "ext-1");
  for (const provider of EXTERNAL_PROVIDERS) {
    for (const access of EXTERNAL_ACCESS) {
      const invocation = externalInvocation(provider, access, { root, runDirectory });
      assert.equal(invocation.command, EXTERNAL_AGENTS[provider].command);
      assert.equal(invocation.cwd, access === "write" ? join(runDirectory, "out") : root);
      assert.equal(invocation.confinement, EXTERNAL_AGENTS[provider].access[access].confinement);
      for (const value of invocation.args) assert.match(value, /^[\w./:=-]+$/, `${provider} ${access}: ${value}`);
      assert.equal(invocation.args.some((value) => value.includes("mi proyecto")), false);
    }
  }
  const codexRead = externalInvocation("codex", "read", { root, runDirectory });
  assert.deepEqual(codexRead.args, ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "-o", ".Nilo/runtime/external/ext-1/last-message.md", "-"]);
  assert.equal(codexRead.lastMessage, join(runDirectory, "last-message.md"));
  const codexWrite = externalInvocation("codex", "write", { root, runDirectory });
  assert.deepEqual(codexWrite.args.slice(4, 8), ["--sandbox", "workspace-write", "-o", "../last-message.md"]);
  assert.equal(codexWrite.confinement, "enforced");
  const claudeWrite = externalInvocation("claude", "write", { root, runDirectory });
  assert.deepEqual(claudeWrite.args, ["-p", "--output-format", "text", "--permission-mode", "acceptEdits", "--add-dir", "../../../../.."]);
  assert.equal(claudeWrite.lastMessage, null);
  assert.equal(claudeWrite.confinement, "instructed");
  assert.deepEqual(externalInvocation("claude", "read", { root, runDirectory }).args, ["-p", "--output-format", "text", "--permission-mode", "dontAsk"]);
  assert.throws(() => externalInvocation("codex", "admin", { root, runDirectory }), /EXTERNAL-ACCESS/);
});
