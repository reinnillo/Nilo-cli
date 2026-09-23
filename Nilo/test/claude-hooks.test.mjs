import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { FLOW_COMMANDS, OUT_OF_FLOW_COMMANDS, OWNER_GATE_COMMANDS, syncClaudeHooks } from "#agents/hooks";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hooks-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Hooks" }));
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const settingsOf = async (root) => JSON.parse(await readFile(join(root, ".claude", "settings.json"), "utf8"));

test("el sync es opt-in: sin --apply no escribe nada", async (t) => {
  const data = await fixture("preview"); t.after(data.cleanup);
  const preview = await syncClaudeHooks({ project: data.root });
  assert.equal(preview.status, "preview");
  assert.equal(preview.policy, "explicit-sync-only");
  await assert.rejects(() => readFile(join(data.root, ".claude", "settings.json"), "utf8"));
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs"), "utf8"));
});

test("el sync registra los cuatro eventos con la forma que el esquema exige", async (t) => {
  const data = await fixture("aplicado"); t.after(data.cleanup);
  const applied = await syncClaudeHooks({ project: data.root, apply: true });
  assert.equal(applied.status, "configured");
  const settings = await settingsOf(data.root);
  // Los eventos viven bajo la clave `hooks` del settings.json, no en la raíz.
  for (const event of ["SessionStart", "UserPromptSubmit", "PreCompact"]) {
    assert.equal(settings.hooks[event].length, 1);
    assert.equal(settings.hooks[event][0].hooks[0].type, "command");
    assert.match(settings.hooks[event][0].hooks[0].command, /claude-context-hook\.mjs/);
  }
  // El gate de escritura sólo se aplica a las herramientas que escriben.
  const [gate] = settings.hooks.PreToolUse;
  assert.equal(gate.matcher, "Edit|Write|NotebookEdit");
  assert.match(gate.hooks[0].command, /claude-write-gate\.mjs/);

  // La ruta al CLI se fija en el sync: `nilo` en PATH es un shim .cmd en Windows
  // y spawn sin shell no lo ejecuta.
  for (const file of ["claude-context-hook.mjs", "claude-write-gate.mjs"]) {
    const handler = await readFile(join(data.root, ".Nilo", "hooks", file), "utf8");
    assert.doesNotMatch(handler, /\{\{NILO_CLI\}\}/);
    assert.match(handler, /bin[\\/]+nilo\.mjs/);
  }
});

// Un settings.json es del propietario: el sync no puede pisar lo que ya tenía,
// ni acumular copias de sí mismo al repetirse.
test("el sync conserva los hooks ajenos y es idempotente", async (t) => {
  const data = await fixture("ajenos"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  const propio = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mio" }] }] }, theme: "dark" };
  await writeFile(join(data.root, ".claude", "settings.json"), JSON.stringify(propio), "utf8");

  await syncClaudeHooks({ project: data.root, apply: true });
  const repetido = await syncClaudeHooks({ project: data.root, apply: true });
  assert.equal(repetido.preserved_hooks.SessionStart, 1);

  const settings = await settingsOf(data.root);
  assert.equal(settings.theme, "dark");
  assert.equal(settings.hooks.SessionStart.length, 2);
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, "echo mio");
  assert.equal(settings.hooks.SessionStart.filter((entry) => entry.hooks[0].command.includes("claude-context")).length, 1);
});

// La prueba que importa: el handler ejecutado como lo ejecuta Claude —JSON por
// stdin, JSON por stdout— devuelve el estado real y nunca falla la sesión.
test("el handler responde el contrato del hook y reancla con el estado real", async (t) => {
  const data = await fixture("contrato"); t.after(data.cleanup);
  await syncClaudeHooks({ project: data.root, apply: true });
  const handler = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");

  const run = (input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });

  const { error, stdout } = await run({ hook_event_name: "UserPromptSubmit", cwd: data.root });
  assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
  const output = JSON.parse(stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const context = output.hookSpecificOutput.additionalContext;
  assert.match(context, /nilo-estado-autoritativo/);
  assert.match(context, /"next"/);
  // La precedencia es explícita: el payload manda sobre lo que el agente recuerde.
  assert.match(context, /manda este payload/);
});

// La compactación es justo lo que el propietario quiere evitar; si ocurre, el
// estado tiene que viajar dentro del resumen y el aviso tiene que verse.
test("PreCompact mete el estado en el resumen y avisa al propietario", async (t) => {
  const data = await fixture("precompact"); t.after(data.cleanup);
  await syncClaudeHooks({ project: data.root, apply: true });
  const handler = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");
  const { error, stdout } = await new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: data.root }, (e, out) => resolve({ error: e, stdout: out }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreCompact", cwd: data.root }));
  });
  assert.equal(error, null);
  const output = JSON.parse(stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "PreCompact");
  assert.match(output.hookSpecificOutput.additionalContext, /nilo-estado-autoritativo/);
  assert.match(output.systemMessage, /HANDOFF/);
});

// El gate ejecutado como lo ejecuta Claude. Lo que importa aquí no es sólo que
// pregunte, sino que NUNCA deniegue y que nunca rompa la sesión.
test("el gate de escritura pregunta sin claim, permite el estado del harness y jamás deniega", async (t) => {
  const data = await fixture("gate"); t.after(data.cleanup);
  await syncClaudeHooks({ project: data.root, apply: true });
  const gate = join(data.root, ".Nilo", "hooks", "claude-write-gate.mjs");

  const run = (toolInput) => new Promise((resolve) => {
    const child = execFile(process.execPath, [gate], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd: data.root, tool_input: toolInput }));
  });

  const producto = await run({ file_path: join(data.root, "src", "app.mjs") });
  assert.equal(producto.error, null, "un gate que falla bloquearía el trabajo del propietario");
  const decision = JSON.parse(producto.stdout).hookSpecificOutput;
  assert.equal(decision.permissionDecision, "ask");
  assert.notEqual(decision.permissionDecision, "deny");
  assert.match(decision.permissionDecisionReason, /sin claim activo/);

  const harness = await run({ file_path: join(data.root, ".Nilo", "runtime", "nota.json") });
  assert.equal(JSON.parse(harness.stdout).hookSpecificOutput.permissionDecision, "allow");

  // Sin ruta que evaluar no hay nada que decidir: callar es más honesto que
  // inventar un veredicto.
  const vacio = await run({});
  assert.equal(vacio.error, null);
  assert.equal(vacio.stdout, "");
});

test("un transcript ilegible no rompe el hook: sigue reanclando sin medición", async (t) => {
  const data = await fixture("transcript"); t.after(data.cleanup);
  await syncClaudeHooks({ project: data.root, apply: true });
  const handler = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");
  const { error, stdout } = await new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: data.root }, (e, out) => resolve({ error: e, stdout: out }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", cwd: data.root, transcript_path: join(data.root, "no-existe.jsonl") }));
  });
  assert.equal(error, null);
  const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /"measured": false/);
});

// El flujo de una unit son decenas de comandos `nilo` encadenados. Si el
// proveedor pregunta por cada uno, el propietario deja de leer lo que aprueba y
// el gate que de verdad importa se pierde entre el ruido.
test("el sync autoriza los comandos del flujo y deja preguntando los gates del propietario", async (t) => {
  const data = await fixture("permisos"); t.after(data.cleanup);
  const applied = await syncClaudeHooks({ project: data.root, apply: true });
  const settings = await settingsOf(data.root);
  const allow = settings.permissions.allow;

  for (const command of ["next", "claim", "delegation:add", "code:run:start", "code:run:develop",
    "code:run:audit", "code:run:debug:open", "code:run:debug", "quality:run", "close:prepare", "close"]) {
    assert.ok(allow.includes(`Bash(nilo ${command}:*)`), `el flujo se para en nilo ${command}`);
    assert.ok(allow.includes(`Bash(nilo ${command})`), `nilo ${command} sin argumentos también es el flujo`);
  }

  // La frontera del rol: conceder aislamiento, red, capacidades o conocimiento
  // publicado sigue siendo una decisión del propietario, comando a comando.
  for (const gate of ["quality:runner:configure", "quality:approve", "execution:approve", "skills:install",
    "knowledge:share", "external:contract:record", "security:authorize", "init", "uninstall", "upgrade",
    "owner:show", "owner:set"]) {
    assert.ok(!allow.some((rule) => rule.startsWith(`Bash(nilo ${gate}`)), `nilo ${gate} no puede autorizarse por adelantado`);
    assert.ok(applied.permissions.owner_gates.includes(gate));
  }
  // `close` está autorizado y `close:prepare` también; ningún prefijo puede
  // colarse hasta un gate que empiece igual.
  assert.ok(!allow.includes("Bash(nilo quality:approve:*)"));
});

// Un settings.json es del propietario también en sus permisos.
test("el sync conserva los permisos del propietario y no se duplica al repetirse", async (t) => {
  const data = await fixture("permisos-ajenos"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  await writeFile(join(data.root, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(git status)", "Bash(nilo next:*)"], deny: ["Bash(rm:*)"] } }), "utf8");

  await syncClaudeHooks({ project: data.root, apply: true });
  const repetido = await syncClaudeHooks({ project: data.root, apply: true });
  const allow = (await settingsOf(data.root)).permissions.allow;
  assert.equal(allow.filter((rule) => rule === "Bash(nilo next:*)").length, 1, "una regla de Nilo no se acumula");
  assert.ok(allow.includes("Bash(git status)"), "una regla ajena se conserva");
  assert.deepEqual((await settingsOf(data.root)).permissions.deny, ["Bash(rm:*)"]);
  assert.equal(repetido.permissions.preserved_allow, 1);
});

// Una lista de comandos escrita a mano se desincroniza con la CLI en silencio:
// autorizar un comando que ya no existe es inofensivo, pero olvidar uno nuevo
// devuelve la interrupción, y autorizar un gate la quita donde hacía falta.
test("la lista de permisos corresponde con los comandos reales de la CLI", async () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  const commands = new Set([...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]));
  for (const command of FLOW_COMMANDS) assert.ok(commands.has(command), `nilo ${command} ya no existe en la CLI`);
  for (const gate of OWNER_GATE_COMMANDS) assert.ok(commands.has(gate), `nilo ${gate} ya no existe en la CLI`);
  const allowed = new Set(FLOW_COMMANDS);
  for (const gate of OWNER_GATE_COMMANDS) assert.ok(!allowed.has(gate), `nilo ${gate} no puede estar en las dos listas`);
  const clasificados = new Set([...FLOW_COMMANDS, ...OWNER_GATE_COMMANDS, ...OUT_OF_FLOW_COMMANDS]);
  const sinClasificar = [...commands].filter((command) => !clasificados.has(command));
  assert.deepEqual(sinClasificar, [], "todo comando nuevo se clasifica: flujo, gate del propietario o fuera del ciclo");
  for (const fuera of OUT_OF_FLOW_COMMANDS) assert.ok(commands.has(fuera), `nilo ${fuera} ya no existe en la CLI`);
  // El perfil del propietario concede autoridad: ningún owner:* se autoriza por adelantado.
  const owner = [...commands].filter((command) => command.startsWith("owner:"));
  assert.ok(owner.length >= 2);
  for (const command of owner) assert.ok(OWNER_GATE_COMMANDS.includes(command), `nilo ${command} tiene que preguntar siempre`);
});
