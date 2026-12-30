import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { codexHookTrust } from "#agents/hook-trust";
import { tomlTables } from "#agents/codex-config";
import { hostOutput, toolDecision } from "#agents/tool-policy";
import { patchPaths, shellCommand, toolWrites } from "#agents/tool-input";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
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

test("una aprobación ajena o una firma antigua no demuestra que Codex ejecutará la protección de Nilo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-trust-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hooks = join(root, ".codex", "hooks.json");
  const config = `[projects.${quote(root)}]\ntrust_level = "trusted"\n\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "firma-antigua"\nenabled = true\n`;
  const result = await codexHookTrust(root, { env: await codexHome(t, config) });
  assert.notEqual(result.hooks, "trusted", "una entrada histórica sin hook instalado no acredita protección");
});

test("aprobar otro PreToolUse no aprueba la guarda de Nilo", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hook-ajeno-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "proyecto");
  const hooks = join(root, ".codex", "hooks.json");
  const document = JSON.parse(await readFile(hooks, "utf8"));
  document.hooks.PreToolUse.unshift({ matcher: "Bash", hooks: [{ type: "command", command: "echo ajeno" }] });
  await writeFile(hooks, JSON.stringify(document));
  const config = `[projects.${quote(root)}]\ntrust_level = "trusted"\n\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "aprobacion-ajena"\nenabled = true\n`;
  const result = await codexHookTrust(root, { env: await codexHome(t, config) });
  assert.notEqual(result.hooks, "trusted");
});

// K1: Nilo observa, sin escribir, si Codex correrá sus hooks en el proyecto.
test("K1: distingue aprobación registrada, evidencia insuficiente y confianza revocada", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "Mi Proyecto "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "Ventas");
  const hooks = join(root, ".codex", "hooks.json");
  const project = (platform) => (platform === "win32" ? root.toLowerCase() : root);
  const config = (approved) => `model = "gpt-5"\n\n[projects.${quote(project(process.platform))}]\ntrust_level = "trusted"\n\n[hooks.state]\n\n`
    + `[hooks.state.${quote(`${hooks}:session_start:0:0`)}]\ntrusted_hash = "abc"\nenabled = true\n`
    + (approved ? `\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "def"\nenabled = true\n` : "");
  const trusted = await codexHookTrust(root, { env: await codexHome(t, config(true)) });
  assert.deepEqual([trusted.hooks, trusted.project_trusted, trusted.hooks_approved], ["trusted", true, true]);
  assert.equal(trusted.verified, false, "una firma registrada no acredita que siga vigente");
  const unapproved = await codexHookTrust(root, { env: await codexHome(t, config(false)) });
  assert.deepEqual([unapproved.hooks, unapproved.hooks_approved], ["unknown", null]);
  assert.match(unapproved.remedy, /aprueba los hooks de Nilo en su \/hooks, una vez y por el propietario: Nilo no escribe esa confianza/);
  const stranger = await codexHookTrust(join(tmpdir(), "otro"), { env: await codexHome(t, config(true)) });
  assert.deepEqual([stranger.hooks, stranger.project_trusted], ["unknown", null]);
  const missing = await codexHookTrust(root, { env: await codexHome(t, null) });
  assert.equal(missing.hooks, "unknown");
});

test("K1: en Windows la ruta se compara sin mayúsculas, con espacios, y un directorio padre de confianza cubre al proyecto", async (t) => {
  const root = "C:\\Users\\Ana\\Mi Proyecto\\Ventas";
  const config = `[projects.'c:\\users\\ana\\mi proyecto']\ntrust_level = "trusted"\n\n[hooks.state.'C:\\Users\\Ana\\Mi Proyecto\\Ventas\\.codex\\hooks.json:pre_tool_use:0:0']\ntrusted_hash = "x"\nenabled = true\n`;
  const trust = await codexHookTrust(root, { env: await codexHome(t, config), platform: "win32",
    inspect: async () => ({ status: "present", hooks: [{ protects: true, slots: [{ entry: 0, hook: 0 }] }] }) });
  assert.equal(trust.hooks, "trusted");
  assert.deepEqual(tomlTables("[a.'b.c']\nk = 'v'\n")[1], { keys: ["a", "b.c"], values: { k: "v" } });
});

test("K1: la revocación explícita y la regla del proyecto más específico prevalecen", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hook-revocado-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "proyecto");
  const hooks = join(root, ".codex", "hooks.json");
  const base = `[projects.${quote(parent)}]\ntrust_level = "trusted"\n\n[projects.${quote(root)}]\ntrust_level = "untrusted"\n`;
  assert.equal((await codexHookTrust(root, { env: await codexHome(t, base) })).hooks, "untrusted");
  const disabled = `[projects.${quote(root)}]\ntrust_level = "trusted"\n\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "abc"\nenabled = false\n`;
  assert.equal((await codexHookTrust(root, { env: await codexHome(t, disabled) })).hooks, "untrusted");
});

test("doctor no presenta una firma no comprobada como protección verificada", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hook-doctor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "proyecto");
  const hooks = join(root, ".codex", "hooks.json");
  const config = `[projects.${quote(root)}]\ntrust_level = "trusted"\n\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "registrada"\nenabled = true\n`;
  const home = await codexHome(t, config);
  const previous = process.env.CODEX_HOME; process.env.CODEX_HOME = home.CODEX_HOME;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const { doctor } = await import("#validation/doctor");
  const check = (await doctor(root)).checks.find((item) => item.id === "codex-hooks");
  assert.equal(check.status, "INFO");
  assert.match(check.detail, /no se puede comprobar.*firma/i);
});

// K2: una sola política de protección para todos los proveedores.
test("K2: las rutas que escribe una herramienta salen de Edit/Write y de las cabeceras de apply_patch; el shell, de Bash", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: src/b.js\n+z\n*** Update File: src/c.js\n*** Move to: src/d.js\n*** Delete File: src/e.js\n*** End Patch";
  assert.deepEqual(patchPaths(patch), ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"]);
  assert.deepEqual(toolWrites("apply_patch", { command: patch }), ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"]);
  assert.deepEqual(toolWrites("Edit", { file_path: "src/a.js" }), ["src/a.js"]);
  assert.deepEqual(toolWrites("Read", { file_path: "src/a.js" }), []);
  assert.equal(shellCommand("Bash", { command: "git status" }), "git status");
  // La shell de Claude Code en Windows sin Git Bash (1.3.0): la guarda de Git la ve igual.
  assert.equal(shellCommand("PowerShell", { command: "git push" }), "git push");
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

test("un subagente nativo identificado por Claude no puede modificar el índice Git", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-native-git-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "proyecto");
  const { trackSubagent } = await import("#runtime/live-subagents");
  await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: "principal", agent_id: "native-developer", agent_type: "nilo-developer" } });
  await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: "principal", agent_id: "other-agent", agent_type: "custom-agent" } });
  const hook = join(root, ".Nilo", "hooks", "claude-git-guard.mjs");
  const input = { hook_event_name: "PreToolUse", session_id: "principal", agent_id: "native-developer", tool_name: "Bash", tool_input: { command: "git add src/a.js" } };
  const run = spawnSync(process.execPath, [hook], { cwd: root, encoding: "utf8", input: JSON.stringify(input),
    env: { ...process.env, NILO_EXTERNAL_RUN: "", NILO_ROLE_AGENT: "" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, "deny");
  const shared = await toolDecision(root, input, { env: {} });
  assert.equal(shared.decision, "deny", "la política común aplica la misma identidad");
  const other = spawnSync(process.execPath, [hook], { cwd: root, encoding: "utf8", input: JSON.stringify({ ...input, agent_id: "other-agent" }),
    env: { ...process.env, NILO_EXTERNAL_RUN: "", NILO_ROLE_AGENT: "" } });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.stdout, "", "un subagente ajeno a Nilo conserva sus permisos");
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

// RS1 (1.3.0): el subagente nativo de Codex liga su claim por el mismo hook que en Claude, y escribe en su reserva.
test("RS1: en Codex el claim del subagente se liga a su agent_id por el PostToolUse y el gate le deja escribir en su reserva; a otro, no", async (t) => {
  const { claimWorkItem, listClaims, releaseClaim } = await import("#work/claims");
  const { afterTool } = await import("#agents/codex-after");
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-claim-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "codex-claim");
  // En Codex va en su único hook de después de cada herramienta (HK3, 1.8.6).
  for (const [provider, handler] of [["claude", "claim"], ["codex", "codexAfter"]]) {
    const entry = hooksFor(provider).find((hook) => hook.handler === handler);
    assert.equal(entry?.event, "PostToolUse", `${provider} instala el hook del claim`);
    assert.ok(new RegExp(`^(?:${entry.matcher})$`).test("Bash"), `${provider}: tras cada orden`);
    assert.ok(providerGuarantees(provider).hook_installed.some((item) => item.guarantee === "claim"));
  }
  // El subagente de Codex: agent_id de su hilo y session_id del padre.
  const thread = "019a-hilo-subagente";
  const patch = { hook_event_name: "PreToolUse", session_id: "S-padre", agent_id: thread, tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Add File: src/nuevo.mjs\n+x\n*** End Patch" } };
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "ui-ux-codex", role: "developer", ttlSeconds: 900 });
  // Sin vínculo (lo que pasaba): su propia reserva se le niega.
  assert.equal((await toolDecision(root, patch, { env: {} })).decision, "deny");
  await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: "ui-ux-codex" });
  // La salida del shell de Codex, como texto con su cabecera o como objeto: cada forma sobre un claim nuevo.
  const shapes = [(printed) => `Exit code: 0\nWall time: 0.4 seconds\nOutput:\n${printed}\n`, (printed) => ({ output: printed, exit_code: 0 })];
  for (const shape of shapes) {
    const fresh = await claimWorkItem({ project: root, id: UNIT, owner: "ui-ux-codex", role: "developer", ttlSeconds: 900 });
    const tool_response = shape(JSON.stringify({ claim_id: fresh.claim_id, work_item_id: UNIT }));
    await afterTool({ root, env: {}, input: { hook_event_name: "PostToolUse", session_id: "S-padre", agent_id: thread, tool_name: "Bash",
      tool_input: { command: `nilo claim --id ${UNIT} --owner ui-ux-codex --role developer` }, tool_response } });
    const held = (await listClaims(root)).find((entry) => entry.claim_id === fresh.claim_id);
    assert.equal(held.agent_id, thread, `ligado con la forma ${typeof tool_response}`);
    assert.deepEqual(await toolDecision(root, patch, { env: {} }), { decision: "allow", notices: [] });
    // Otro agente sigue sin poder escribir en esa reserva.
    assert.equal((await toolDecision(root, { ...patch, agent_id: "019a-otro-hilo" }, { env: {} })).decision, "deny");
    await releaseClaim({ project: root, id: UNIT, claimId: fresh.claim_id, owner: "ui-ux-codex" });
  }
});

// RD7 (1.6.0): un run de rol de Codex arrancaba con todas las funciones que Codex activa por defecto. En 0.159.0
// `plugins` sola trae 17,7 KB de skills al primer turno (`codex debug prompt-input`: 36 099 bytes con ella, 20 161 sin
// ella), y navegador, uso del ordenador, imágenes y apps son herramientas que el developer y el explorer no usan. Un run
// real de 0.159.0 sin ellas bajó su primer turno de 24 312 a 13 860 tokens de entrada y siguió editando y ejecutando.
test("RD7: el run de developer y explorer en Codex apaga las funciones declaradas, también al reanudar; los demás roles no", () => {
  const declared = EXTERNAL_AGENTS.codex.roleRuns.disable;
  assert.match(declared.verified, /^\d+\.\d+\.\d+$/, "contrastado con una versión de Codex");
  assert.ok(declared.features.includes("plugins"));
  const flags = (args) => args.flatMap((arg, index) => (arg === "--disable" ? [args[index + 1]] : []));
  for (const role of ["developer", "explorer"]) {
    for (const restricted of [false, true]) {
      const args = EXTERNAL_AGENTS.codex.roleRuns.args({ restricted, role });
      assert.deepEqual(flags(args), [...declared.features], `${role}: apaga lo declarado`);
      assert.ok(args.indexOf("--disable") < args.indexOf("-"), `${role}: las opciones van antes de la tarea por stdin`);
      assert.deepEqual(flags(EXTERNAL_AGENTS.codex.roleRuns.resume({ session: "s-1", restricted, role })), [...declared.features], `${role}: también al reanudar`);
    }
  }
  for (const role of ["ui-ux", "debugger", "hack", "auditor", undefined]) {
    assert.deepEqual(flags(EXTERNAL_AGENTS.codex.roleRuns.args({ restricted: false, role })), [], `${role}: sin declarar, no se apaga nada`);
  }
  assert.deepEqual([...declared.roles].sort(), ["developer", "explorer"]);
});
