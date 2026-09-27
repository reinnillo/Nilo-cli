import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { FLOW_COMMANDS, OUT_OF_FLOW_COMMANDS, OWNER_GATE_COMMANDS, syncAgentIntegration } from "#agents/hooks";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hooks-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Hooks" }));
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const settingsOf = async (root) => JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));

test("el sync sin --apply es una vista previa: no escribe nada", async (t) => {
  const data = await fixture("preview"); t.after(data.cleanup);
  // init ya la instala (I2): se parte de un proyecto sin ella.
  await rm(join(data.root, ".claude"), { recursive: true, force: true });
  await rm(join(data.root, ".Nilo", "hooks"), { recursive: true, force: true });
  const preview = await syncAgentIntegration({ project: data.root });
  assert.equal(preview.status, "preview");
  assert.equal(preview.policy, "default-on");
  await assert.rejects(() => readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs"), "utf8"));
});

test("el sync registra los cuatro eventos con la forma que el esquema exige", async (t) => {
  const data = await fixture("aplicado"); t.after(data.cleanup);
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(applied.status, "configured");
  const settings = await settingsOf(data.root);
  // Los eventos viven bajo la clave `hooks` de la configuración, no en la raíz.
  for (const event of ["SessionStart", "UserPromptSubmit", "PreCompact"]) {
    const context = settings.hooks[event].filter((entry) => /claude-context-hook\.mjs/.test(entry.hooks[0].command));
    assert.equal(context.length, 1);
    assert.equal(context[0].hooks[0].type, "command");
  }
  // El relevo (A1) escucha la presencia, el arranque y el fin de cada turno.
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    assert.equal(settings.hooks[event].filter((entry) => /claude-relay-hook\.mjs/.test(entry.hooks[0].command)).length, 1);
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

// La configuración de .claude es del propietario: el sync no puede pisar lo que ya tenía,
// ni acumular copias de sí mismo al repetirse.
test("el sync conserva los hooks ajenos y es idempotente", async (t) => {
  const data = await fixture("ajenos"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  const propio = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mio" }] }] }, theme: "dark" };
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify(propio), "utf8");

  await syncAgentIntegration({ project: data.root, apply: true });
  const repetido = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(repetido.preserved_hooks.SessionStart, 1);

  const settings = await settingsOf(data.root);
  assert.equal(settings.theme, "dark");
  assert.equal(settings.hooks.SessionStart.length, 4, "el ajeno, el de contexto, el de relevo y el de subagentes");
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, "echo mio");
  assert.equal(settings.hooks.SessionStart.filter((entry) => entry.hooks[0].command.includes("claude-context")).length, 1);
});

// La prueba que importa: el handler ejecutado como lo ejecuta Claude —JSON por
// stdin, JSON por stdout— devuelve el estado real y nunca falla la sesión.
test("el handler responde el contrato del hook y reancla con el estado real", async (t) => {
  const data = await fixture("contrato"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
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
  await syncAgentIntegration({ project: data.root, apply: true });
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
  await syncAgentIntegration({ project: data.root, apply: true });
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
  await syncAgentIntegration({ project: data.root, apply: true });
  const handler = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");
  const { error, stdout } = await new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: data.root }, (e, out) => resolve({ error: e, stdout: out }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", cwd: data.root, transcript_path: join(data.root, "no-existe.jsonl") }));
  });
  assert.equal(error, null);
  const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /"measured":false/);
});

// El flujo de una unit son decenas de comandos `nilo` encadenados. Si el
// proveedor pregunta por cada uno, el propietario deja de leer lo que aprueba y
// el gate que de verdad importa se pierde entre el ruido.
test("el sync autoriza los comandos del flujo y deja preguntando los gates del propietario", async (t) => {
  const data = await fixture("permisos"); t.after(data.cleanup);
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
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

// La configuración de .claude es del propietario también en sus permisos.
test("el sync conserva los permisos del propietario y no se duplica al repetirse", async (t) => {
  const data = await fixture("permisos-ajenos"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  await writeFile(join(data.root, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { allow: ["Bash(git status)", "Bash(nilo next:*)"], deny: ["Bash(rm:*)"] } }), "utf8");

  await syncAgentIntegration({ project: data.root, apply: true });
  const repetido = await syncAgentIntegration({ project: data.root, apply: true });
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

// X1 (5.13.0): el estado se reinyectaba entero en cada turno aunque no hubiera
// cambiado. Ahora viaja sólo cuando cambia; al abrir sesión y al compactar va
// siempre completo, y ante cualquier duda con la caché, completo: nunca menos.
async function hookRunner(root) {
  const handler = join(root, ".Nilo", "hooks", "claude-context-hook.mjs");
  return (event, extra = {}) => new Promise((resolve) => {
    const child = execFile(process.execPath, [handler], { cwd: root }, (error, stdout) => {
      assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
      resolve(JSON.parse(stdout).hookSpecificOutput.additionalContext);
    });
    child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: "sesion-x1", ...extra }));
  });
}

test("sin cambios de estado, el segundo turno recibe una sola línea", async (t) => {
  const data = await fixture("diferencia"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const hook = await hookRunner(data.root);

  const inicio = await hook("SessionStart");
  assert.match(inicio, /nilo-estado-autoritativo/);
  assert.match(inicio, /manda este payload/);
  assert.match(inicio, /Politica de sesion/);

  const turno = await hook("UserPromptSubmit");
  assert.equal(turno.split("\n").length, 1, "un turno sin cambios no reinyecta el payload");
  assert.match(turno, /^estado Nilo sin cambios · unit - · paso: /);
  assert.ok(turno.length < 200);

  // Otra sesión no hereda la caché de ésta.
  const otra = await hook("UserPromptSubmit", { session_id: "otra-sesion" });
  assert.match(otra, /manda este payload/);
});

test("un cambio de estado reinyecta el payload, y /clear y PreCompact lo dan completo", async (t) => {
  const data = await fixture("cambio"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const hook = await hookRunner(data.root);
  await hook("SessionStart");
  assert.match(await hook("UserPromptSubmit"), /sin cambios/);

  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-X1", goal: "Unit que cambia el estado del proyecto",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const cambio = await hook("UserPromptSubmit");
  assert.match(cambio, /cambio="si"/);
  assert.match(cambio, /"unit_id":"UNIT-X1"/);
  assert.match(await hook("UserPromptSubmit"), /^estado Nilo sin cambios · unit UNIT-X1 · paso: /);

  // Con la caché al día, /clear (SessionStart) y PreCompact siguen dando todo.
  for (const event of ["SessionStart", "PreCompact"]) {
    const completo = await hook(event);
    assert.match(completo, /manda este payload/, `${event} tiene que inyectar completo`);
    assert.match(completo, /"unit_id":"UNIT-X1"/);
  }
});

test("si la caché no se puede leer ni escribir, el turno inyecta completo", async (t) => {
  const data = await fixture("cache-rota"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const hook = await hookRunner(data.root);
  await hook("SessionStart");
  // Un directorio donde va el fichero de caché: ni se lee ni se escribe.
  const cache = join(data.root, ".Nilo", "runtime", "context", "hook-sesion-x1.json");
  await rm(cache, { force: true });
  await mkdir(cache, { recursive: true });
  const turno = await hook("UserPromptSubmit");
  assert.match(turno, /manda este payload/);
  assert.match(await hook("UserPromptSubmit"), /manda este payload/, "sin caché escrita no puede decir 'sin cambios'");
  // Sin session_id no hay caché que valga: completo.
  assert.match(await hook("UserPromptSubmit", { session_id: undefined }), /manda este payload/);
});

test("el next compacto pesa bastante menos que el completo y conserva el estado", async (t) => {
  const data = await fixture("tamano"); t.after(data.cleanup);
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-TAMANO", goal: "Unit para medir el payload de next",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const nilo = (...args) => execFileSync(process.execPath, [cli, "next", "--project", data.root, ...args], { encoding: "utf8" });
  const completo = nilo("--context-tokens", "1000", "--context-limit", "200000");
  const compacto = nilo("--compact", "--context-tokens", "1000", "--context-limit", "200000");
  assert.equal(compacto.trim().split("\n").length, 1);
  const estado = JSON.parse(compacto);
  assert.equal(estado.active.unit_id, "UNIT-TAMANO");
  assert.equal(estado.next.command, JSON.parse(completo).next.command);
  assert.equal(estado.project, undefined, "sin ruta absoluta");
  assert.equal(estado.authority, undefined, "la precedencia va una vez, en SessionStart");
  assert.equal(estado.session.policy, undefined);
  assert.equal(estado.session.action, "CONTINUE");
  const ahorro = 1 - Buffer.byteLength(compacto) / Buffer.byteLength(completo);
  assert.ok(ahorro >= 0.4, `el compacto sólo ahorra ${Math.round(ahorro * 100)}% (${Buffer.byteLength(compacto)} de ${Buffer.byteLength(completo)} bytes)`);
  // --full anula el modo agente.
  const forzado = execFileSync(process.execPath, [cli, "next", "--project", data.root, "--full"],
    { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  assert.ok(JSON.parse(forzado).authority);
});

// K5 (5.13.0): tras cada edición, el índice recoge el fichero tocado sin esperar
// al refresco perezoso de la próxima consulta, y un fallo nunca bloquea la edición.
async function indexHook(root, input) {
  const hook = join(root, ".Nilo", "hooks", "claude-index-hook.mjs");
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [hook], { cwd: root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

test("una edición seguida de find devuelve el cambio sin refresco perezoso", async (t) => {
  const data = await fixture("indice-edicion"); t.after(data.cleanup);
  const { buildProjectIndex, findInProject } = await import("#knowledge/project-index");
  await mkdir(join(data.root, "src"), { recursive: true });
  await writeFile(join(data.root, "src", "rutas.mjs"), "export const base = 1;\n", "utf8");
  await buildProjectIndex({ project: data.root });
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(applied.events.find((entry) => entry.event === "PostToolUse"), { event: "PostToolUse", matcher: "Edit|Write|NotebookEdit" });
  assert.match((await settingsOf(data.root)).hooks.PostToolUse[0].hooks[0].command, /claude-index-hook\.mjs/);

  await writeFile(join(data.root, "src", "rutas.mjs"), "export const base = 1;\nexport function normalizarDestino() {}\n", "utf8");
  const antes = await findInProject({ project: data.root, query: "normalizarDestino", kind: "symbol", refresh: false });
  assert.equal(antes.results.length, 0, "sin el hook, el índice guardado aún no lo sabe");
  const run = await indexHook(data.root, { hook_event_name: "PostToolUse", tool_name: "Edit", cwd: data.root,
    tool_input: { file_path: join(data.root, "src", "rutas.mjs") } });
  assert.equal(run.error, null);
  assert.equal(run.stdout, "", "un hook posterior no tiene nada que decir");
  const despues = await findInProject({ project: data.root, query: "normalizarDestino", kind: "symbol", refresh: false });
  assert.equal(despues.results[0]?.at, "src/rutas.mjs:2");
});

test("un fallo del hook de índice nunca bloquea la edición", async (t) => {
  const data = await fixture("indice-fallo"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  for (const input of ["no es json", {}, { tool_input: { file_path: join(tmpdir(), "fuera-del-proyecto.mjs") } },
    { cwd: data.root, tool_input: { file_path: join(data.root, "src", "sin-indice.mjs") } }]) {
    const run = await indexHook(data.root, input);
    assert.equal(run.error, null, `el hook falló con ${JSON.stringify(input)}`);
    assert.equal(run.stdout, "");
  }
  // Sin índice construido no lo construye en mitad de una edición.
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "runtime", "index", "meta.json"), "utf8"));
});

test("las consultas del índice se autorizan por adelantado: son de sólo lectura y no conceden autoridad", async (t) => {
  const data = await fixture("indice-permisos"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const allow = (await settingsOf(data.root)).permissions.allow;
  for (const command of ["find", "outline", "related", "where", "brief", "guide", "index"]) {
    assert.ok(FLOW_COMMANDS.includes(command), `nilo ${command} sin clasificar`);
    assert.ok(allow.includes(`Bash(nilo ${command}:*)`), `nilo ${command} pediría permiso en cada consulta`);
  }
});

// I1 (6.0.0): toda la integración lleva rutas de esta máquina y va a la
// configuración local, que no se comparte. De la compartida sólo sale lo de Nilo.
test("el sync escribe la integración en settings.local.json y saca las entradas de Nilo de settings.json", async (t) => {
  const data = await fixture("local"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  // Lo que dejaba una versión anterior en el fichero compartido, junto a lo ajeno.
  const legacyHook = { hooks: [{ type: "command", command: `"node" "${join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs")}"` }] };
  await writeFile(join(data.root, ".claude", "settings.json"), JSON.stringify({ theme: "dark",
    hooks: { SessionStart: [legacyHook, { hooks: [{ type: "command", command: "echo compartido" }] }], PreCompact: [legacyHook] },
    permissions: { allow: ["Bash(nilo next:*)", "Bash(git status)"] }, env: { NILO_AGENT: "1", EQUIPO: "si" } }), "utf8");

  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(applied.settings, ".claude/settings.local.json");
  assert.equal(applied.shared_settings.nilo_entries_removed, true);
  const shared = JSON.parse(await readFile(join(data.root, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(shared, { theme: "dark", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo compartido" }] }] },
    permissions: { allow: ["Bash(git status)"] }, env: { EQUIPO: "si" } });

  const local = await settingsOf(data.root);
  assert.match(local.statusLine.command, /claude-statusline\.mjs/);
  assert.deepEqual(local.enabledMcpjsonServers, ["nilo"], "Nilo pre-aprueba sólo su propio servidor");
  assert.equal(local.env.NILO_AGENT, "1");
  assert.ok(local.permissions.allow.includes("Bash(nilo next:*)"));
  const mcp = JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.nilo.args.slice(1), ["mcp", "--project", data.root]);
  assert.match(await readFile(join(data.root, ".gitignore"), "utf8"), /^\/\.claude\/settings\.local\.json$/m);
  const record = JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "agents", "integration.json"), "utf8"));
  assert.equal(record.version, applied.version);

  // Un segundo sync no duplica nada, ni aquí ni en .gitignore.
  await syncAgentIntegration({ project: data.root, apply: true });
  const again = await settingsOf(data.root);
  assert.deepEqual(again, local);
  assert.equal((await readFile(join(data.root, ".gitignore"), "utf8")).match(/settings\.local\.json/g).length, 1);
});

test("una statusline previa se guarda al reemplazarla y --remove la restaura con todo lo ajeno", async (t) => {
  const data = await fixture("statusline"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  const mine = { type: "command", command: "mi-statusline.sh" };
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify({ statusLine: mine,
    enabledMcpjsonServers: ["otro"], permissions: { allow: ["Bash(ls)"] } }), "utf8");
  await writeFile(join(data.root, ".mcp.json"), JSON.stringify({ mcpServers: { otro: { command: "otro" } } }), "utf8");

  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(applied.statusline.replaced, true);
  assert.match((await settingsOf(data.root)).statusLine.command, /claude-statusline\.mjs/);
  assert.deepEqual((await settingsOf(data.root)).enabledMcpjsonServers, ["otro", "nilo"]);
  // Un segundo sync no guarda la de Nilo como «anterior».
  await syncAgentIntegration({ project: data.root, apply: true });

  const { removeAgentIntegration } = await import("#agents/hooks");
  const removed = await removeAgentIntegration({ project: data.root, apply: true });
  assert.equal(removed.statusline_restored, true);
  assert.deepEqual(await settingsOf(data.root), { statusLine: mine, enabledMcpjsonServers: ["otro"], permissions: { allow: ["Bash(ls)"] } });
  assert.deepEqual(JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8")), { mcpServers: { otro: { command: "otro" } } });
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "runtime", "agents", "integration.json"), "utf8"));
});
