import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexHookTrust, tomlTables } from "#agents/hook-trust";
import { hostOutput, patchPaths, shellCommand, toolDecision, toolWrites } from "#agents/tool-policy";
import { EXTERNAL_AGENTS } from "#agents/external-agents";
import { externalConfigProblems, externalSettings, roleConfinement } from "#agents/external-providers";
import { hooksFor, providerGuarantees } from "#agents/hooks";
import { guardGitIdentity } from "#install/git-identity";
import { EXTERNAL_ENV, ROLE_AGENT_ENV } from "#agents/roles";
import { CODE_UNIT, UNIT, proyecto } from "./support/code-cycle.mjs";

// K1–K4 (22.8.0): la otra CLI trabaja la unit con las mismas garantías que un subagente.

async function codexHome(t, config) {
  const home = await mkdtemp(join(tmpdir(), "nilo-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (config !== null) await writeFile(join(home, "config.toml"), config);
  return { CODEX_HOME: home };
}

const quote = (path) => `'${path}'`;

// K1: Nilo observa, sin escribir, si Codex correrá sus hooks en el proyecto.
test("K1: proyecto de confianza con los PreToolUse de Nilo aprobados es trusted; sin aprobar o sin confianza, untrusted con su remedio", async (t) => {
  const root = join(tmpdir(), "Mi Proyecto", "Ventas");
  const hooks = join(root, ".codex", "hooks.json");
  const project = (platform) => (platform === "win32" ? root.toLowerCase() : root);
  const config = (approved) => `model = "gpt-5"\n\n[projects.${quote(project(process.platform))}]\ntrust_level = "trusted"\n\n[hooks.state]\n\n`
    + `[hooks.state.${quote(`${hooks}:session_start:0:0`)}]\ntrusted_hash = "abc"\nenabled = true\n`
    + (approved ? `\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "def"\nenabled = true\n` : "");
  const trusted = await codexHookTrust(root, { env: await codexHome(t, config(true)) });
  assert.deepEqual([trusted.hooks, trusted.project_trusted, trusted.hooks_approved], ["trusted", true, true]);
  const unapproved = await codexHookTrust(root, { env: await codexHome(t, config(false)) });
  assert.deepEqual([unapproved.hooks, unapproved.hooks_approved], ["untrusted", false]);
  assert.match(unapproved.remedy, /aprueba los hooks de Nilo en su \/hooks, una vez y por el propietario: Nilo no escribe esa confianza/);
  const stranger = await codexHookTrust(join(tmpdir(), "otro"), { env: await codexHome(t, config(true)) });
  assert.deepEqual([stranger.hooks, stranger.project_trusted], ["untrusted", false]);
  const missing = await codexHookTrust(root, { env: await codexHome(t, null) });
  assert.equal(missing.hooks, "unknown");
});

test("K1: en Windows la ruta se compara sin mayúsculas, con espacios, y un directorio padre de confianza cubre al proyecto", async (t) => {
  const root = "C:\\Users\\Ana\\Mi Proyecto\\Ventas";
  const config = `[projects.'c:\\users\\ana\\mi proyecto']\ntrust_level = "trusted"\n\n[hooks.state.'C:\\Users\\Ana\\Mi Proyecto\\Ventas\\.codex\\hooks.json:pre_tool_use:0:0']\ntrusted_hash = "x"\nenabled = true\n`;
  const trust = await codexHookTrust(root, { env: await codexHome(t, config), platform: "win32" });
  assert.equal(trust.hooks, "trusted");
  assert.deepEqual(tomlTables("[a.'b.c']\nk = 'v'\n")[1], { keys: ["a", "b.c"], values: { k: "v" } });
});

// K2: una sola política de protección para todos los proveedores.
test("K2: las rutas que escribe una herramienta salen de Edit/Write y de las cabeceras de apply_patch; el shell, de Bash", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: src/b.js\n+z\n*** Update File: src/c.js\n*** Move to: src/d.js\n*** Delete File: src/e.js\n*** End Patch";
  assert.deepEqual(patchPaths(patch), ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"]);
  assert.deepEqual(toolWrites("apply_patch", { command: patch }), ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"]);
  assert.deepEqual(toolWrites("Edit", { file_path: "src/a.js" }), ["src/a.js"]);
  assert.deepEqual(toolWrites("Read", { file_path: "src/a.js" }), []);
  assert.equal(shellCommand("Bash", { command: "git status" }), "git status");
  assert.equal(shellCommand("Bash", { command: ["bash", "-lc", "git commit -m x"] }), "bash -lc git commit -m x");
  assert.equal(shellCommand("apply_patch", { command: patch }), null);
});

test("K2: en el run de un rol, Git que muta se deniega y el de sólo lectura no; fuera de un run, nada cambia", async () => {
  const run = { [EXTERNAL_ENV]: "run-1", [ROLE_AGENT_ENV]: "dev-1" };
  for (const command of ["git commit -m x", "git add src/a.js", "git push origin main", "git reset --hard", "git -C web stash"]) {
    const verdict = await guardGitIdentity({ project: tmpdir(), hook: "claude", command, env: run });
    assert.deepEqual([verdict.ok, verdict.code], [false, "ROLE-RUN-GIT-FORBIDDEN"], command);
  }
  for (const command of ["git status", "git diff --stat", "git log --oneline -3", "git show HEAD"]) {
    assert.notEqual((await guardGitIdentity({ project: tmpdir(), hook: "claude", command, env: run })).code, "ROLE-RUN-GIT-FORBIDDEN", command);
  }
  assert.notEqual((await guardGitIdentity({ project: tmpdir(), hook: "claude", command: "git add src/a.js", env: {} })).code, "ROLE-RUN-GIT-FORBIDDEN");
});

test("K2: la misma decisión para Claude y para Codex, en la forma de cada host: Codex sólo deniega con motivo", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tool-gate-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "gate");
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  assert.ok(config);
  // Lo que sólo cambia la CLI se deniega igual por Edit (Claude) que por apply_patch (Codex).
  const claude = await toolDecision(root, { tool_name: "Write", tool_input: { file_path: ".Nilo/config.json" } }, { env: {} });
  const codex = await toolDecision(root, { tool_name: "apply_patch", turn_id: "t", tool_input: { command: "*** Begin Patch\n*** Update File: .Nilo/config.json\n*** End Patch" } }, { env: {} });
  assert.equal(claude.decision, "deny");
  assert.equal(codex.reason, claude.reason);
  assert.deepEqual(hostOutput("codex", codex), { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: codex.reason } });
  // Permitir en Codex es callar: no admite allow, ask ni updatedInput.
  assert.equal(hostOutput("codex", { decision: "allow", notices: ["Nilo: aviso"] }), null);
  assert.deepEqual(hostOutput("claude", { decision: "allow", notices: ["Nilo: aviso"] }).hookSpecificOutput.additionalContext, "Nilo: aviso");
});

test("K2: en el run de un rol, apply_patch dentro de la reserva pasa, fuera la extiende con aviso y en la reserva de otra unit se deniega, igual que Edit", async (t) => {
  const { claimWorkItem, bindClaim } = await import("#work/claims");
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  const parent = await mkdtemp(join(tmpdir(), "nilo-run-writes-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "escrituras");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-OTRA", goal: "Otra unit con su propia reserva en lib", risk: "medium",
    readSet: ["lib/**"], writeSet: ["lib/**"], acceptance: ["ok"], tests: ["node --version"] });
  for (const [unit, agent] of [[UNIT, "dev-codex"], ["UNIT-OTRA", "dev-otro"]]) {
    const claim = await claimWorkItem({ project: root, id: unit, owner: agent, role: "developer", ttlSeconds: 900 });
    await bindClaim({ project: root, claimId: claim.claim_id, agentId: agent });
  }
  const env = { [EXTERNAL_ENV]: "run-1", [ROLE_AGENT_ENV]: "dev-codex" };
  const patch = (path) => ({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch` } });
  const edit = (path) => ({ tool_name: "Write", tool_input: { file_path: path } });
  for (const shape of [patch, edit]) {
    assert.deepEqual(await toolDecision(root, shape("src/nuevo.mjs"), { env }), { decision: "allow", notices: [] });
    const other = await toolDecision(root, shape("lib/ajeno.mjs"), { env });
    assert.equal(other.decision, "deny");
    assert.match(other.reason, /reserva de UNIT-OTRA/);
  }
  const outside = await toolDecision(root, patch("docs/fuera.md"), { env });
  assert.equal(outside.decision, "allow");
  assert.match(outside.notices.join(), /se suma a la reserva de UNIT-DONE/);
  // Un parche que toca varias rutas se deniega entero por la primera que no puede escribir.
  const mixed = { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/base.mjs\n*** Update File: lib/ajeno.mjs\n*** End Patch" } };
  assert.equal((await toolDecision(root, mixed, { env })).decision, "deny");
});

test("K2: Codex instala el PreToolUse de protección (apply_patch y Bash) y declara write y git; su catálogo de rol lleva la protección entera", () => {
  const entry = hooksFor("codex").find((hook) => hook.handler === "codexTool");
  assert.deepEqual([entry.event, entry.matcher], ["PreToolUse", "apply_patch|Bash"]);
  const guarantees = providerGuarantees("codex").hook_installed.map((item) => item.guarantee);
  assert.ok(guarantees.includes("write") && guarantees.includes("git"));
  assert.deepEqual([...EXTERNAL_AGENTS.codex.roleRuns.protection].sort(), ["claim", "credentials", "git", "write"]);
  // Contrastado de extremo a extremo con codex exec 0.159.0; lo elige el ejecutor sólo con la confianza observada (K1).
  assert.deepEqual([EXTERNAL_AGENTS.codex.roleRuns.verified, EXTERNAL_AGENTS.codex.roleRuns.hookTrust], ["0.159.0", true]);
});

test("K2: en el run de un rol, un comando de Nilo sin credenciales las resuelve de su entorno; sin NILO_EXTERNAL_RUN, nada", async (t) => {
  const { runCredentials } = await import("#agents/caller-identity");
  const { claimWorkItem, bindClaim } = await import("#work/claims");
  const { delegar } = await import("./support/code-cycle.mjs");
  const parent = await mkdtemp(join(tmpdir(), "nilo-run-identity-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "identidad");
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-codex", role: "developer", ttlSeconds: 900 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "dev-codex" });
  const delegationId = await delegar(root, "dev-codex", "developer");
  const env = { [EXTERNAL_ENV]: "run-1", [ROLE_AGENT_ENV]: "dev-codex" };
  assert.deepEqual(await runCredentials(root, { command: "code:run:develop", env }), { agentId: "dev-codex", claimId: claim.claim_id, delegationId });
  assert.deepEqual(await runCredentials(root, { command: "code:run:develop", env: { [ROLE_AGENT_ENV]: "dev-codex" } }), {}, "el orchestrator no tiene run: sin cambio");
  assert.deepEqual(await runCredentials(root, { command: "delegation:add", env }), {}, "los flags de delegation:add no nombran a quien llama");
});


// K3: el run de un rol respeta el aislamiento del propietario.
test("K3: el run de rol de Codex corre sin --sandbox fijo (el aislamiento del propietario), y restricted vuelve al sandbox con red local", async (t) => {
  const owner = EXTERNAL_AGENTS.codex.roleRuns.args({ restricted: false });
  assert.equal(owner.includes("--sandbox"), false);
  assert.equal(owner.some((arg) => /sandbox_mode/.test(arg)), false);
  const restricted = EXTERNAL_AGENTS.codex.roleRuns.args({ restricted: true });
  assert.deepEqual(restricted.slice(restricted.indexOf("--sandbox"), restricted.indexOf("--sandbox") + 4), ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"]);
  assert.deepEqual(externalConfigProblems({ confinement: "restricted" }), []);
  assert.match(externalConfigProblems({ confinement: "abierto" }).join(), /external.confinement es owner o restricted/);
  const parent = await mkdtemp(join(tmpdir(), "nilo-confinement-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "aislamiento");
  assert.equal((await externalSettings(root)).confinement, "owner");
  assert.deepEqual(await roleConfinement(root, "Codex"), { restricted: false, confinement: "nilo-hooks",
    confinement_source: "el aislamiento que el propietario configuró en Codex; el límite son los hooks de Nilo" });
  const configPath = join(root, ".Nilo", "config.json");
  await writeFile(configPath, JSON.stringify({ ...JSON.parse(await readFile(configPath, "utf8")), external: { confinement: "restricted" } }, null, 2));
  assert.deepEqual([(await roleConfinement(root)).confinement, (await roleConfinement(root)).restricted], ["cli-sandbox", true]);
  // doctor dice qué aislamiento tendrá el run y de dónde sale.
  const { doctor } = await import("#validation/doctor");
  const check = (await doctor(root)).checks.find((entry) => entry.id === "role-run-confinement");
  assert.match(check.detail, /corre con cli-sandbox: el proyecto pide external.confinement restricted/);
  // El run de capacidad (--write en out/) conserva su sandbox.
  assert.equal(EXTERNAL_AGENTS.codex.access.write.sandbox, "workspace-write");
});

// K4: una unit de código no se trabaja con un run de capacidad.
test("K4: external:run --write ligado a una unit de código se niega y lleva al run del rol", async (t) => {
  const { runExternalAgent } = await import("#agents/external-agents");
  const { startAgentSession } = await import("#agents/agents");
  const parent = await mkdtemp(join(tmpdir(), "nilo-not-for-code-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "codigo");
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "s-k4", workItemId: UNIT });
  await assert.rejects(runExternalAgent({ project: root, sessionId: session.session_id, id: UNIT, provider: "codex", write: true, task: "Implementa la unit" }),
    /EXTERNAL-RUN-NOT-FOR-CODE: UNIT-DONE es una unit de código: .*nilo delegation:add --session-id s-k4 --id UNIT-DONE --role developer/);
  assert.ok(CODE_UNIT);

  // Lo que no se niega: leer para una unit de código, el insumo de su capacidad declarada, una unit general y un encargo suelto.
  // Sin la CLI en el PATH, cada uno sigue hasta el error siguiente: ninguno es EXTERNAL-RUN-NOT-FOR-CODE.
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-IMAGEN", goal: "Unit de código que necesita su imagen de portada", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La portada tiene su imagen"], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer", needsExternal: { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla" } });
  await addAuthorizedWorkItem({ project: root, id: "UNIT-GENERAL", goal: "Unit general que redacta un informe", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"], kind: "general" });
  const noCli = { ...process.env, PATH: "", Path: "" };
  for (const extra of [{ id: UNIT, write: false }, { id: "UNIT-IMAGEN", write: true }, { id: "UNIT-GENERAL", write: true }, { initiative: "fixture", write: true }]) {
    await assert.rejects(runExternalAgent({ project: root, sessionId: session.session_id, provider: "codex", task: "Genera el insumo que pide la unit", env: noCli, ...extra }),
      (error) => !/EXTERNAL-RUN-NOT-FOR-CODE/.test(error.message), JSON.stringify(extra));
  }
});
