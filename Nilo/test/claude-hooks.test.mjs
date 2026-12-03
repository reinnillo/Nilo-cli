import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { NEXT_TIME_BUDGET_MS, NILO_RULE, NILO_RULES, statuslineCommand, syncAgentIntegration } from "#agents/hooks";
import { REMOTE_SHELL_DENY } from "#autonomy/machine";
import { claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { safeSessionName } from "#core/session-key";
import { handlerOf } from "./support/hook-entry.mjs";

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
    const context = settings.hooks[event].filter((entry) => /claude-context-hook\.mjs/.test(handlerOf(entry.hooks[0])));
    assert.equal(context.length, 1);
    assert.equal(context[0].hooks[0].type, "command");
  }
  // La autonomía (A2; sin relevo desde 15.0.0) escucha la presencia y el fin de cada turno.
  for (const event of ["UserPromptSubmit", "Stop"]) {
    assert.equal(settings.hooks[event].filter((entry) => /claude-autonomy-hook\.mjs/.test(handlerOf(entry.hooks[0]))).length, 1);
  }
  assert.equal(settings.hooks.SessionStart.some((entry) => /claude-(?:relay|autonomy)-hook\.mjs/.test(handlerOf(entry.hooks[0]))), false);
  // El gate de escritura sólo se aplica a las herramientas que escriben.
  const [gate] = settings.hooks.PreToolUse;
  assert.equal(gate.matcher, "Edit|Write|NotebookEdit");
  assert.match(handlerOf(gate.hooks[0]), /claude-write-gate\.mjs/);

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
  assert.equal(settings.hooks.SessionStart.length, 4, "el ajeno, el de sesión, el de contexto y el de subagentes");
  assert.equal(handlerOf(settings.hooks.SessionStart[0].hooks[0]), "echo mio");
  assert.equal(settings.hooks.SessionStart.filter((entry) => handlerOf(entry.hooks[0]).includes("claude-context")).length, 1);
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
test("PreCompact mete el estado en el resumen, sin avisar de un fallo: compactar es el camino normal (15.0.0)", async (t) => {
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
  assert.equal(output.systemMessage, undefined);
});

// El gate ejecutado como lo ejecuta Claude. Nunca pregunta (P3, 8.0.0) y nunca
// rompe la sesión.
// Permitir no es de Nilo (C4, 21.0.0): una escritura que el gate no deniega queda
// a la evaluación de permisos del host, incluidas las negativas de auto mode. El
// gate sólo deniega o calla; nunca emite `permissionDecision: "allow"`.
test("el gate de escritura nunca pregunta ni autoaprueba: deniega con el remedio o deja la decisión al host", async (t) => {
  const data = await fixture("gate"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const gate = join(data.root, ".Nilo", "hooks", "claude-write-gate.mjs");
  assert.doesNotMatch(await readFile(gate, "utf8"), /"ask"/, "la plantilla no emite ask");

  const run = (toolInput) => new Promise((resolve) => {
    const child = execFile(process.execPath, [gate], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd: data.root, tool_input: toolInput }));
  });

  const producto = await run({ file_path: join(data.root, "src", "app.mjs") });
  assert.equal(producto.error, null, "un gate que falla bloquearía el trabajo");
  assert.equal(producto.stdout, "", "sin units ni claims, la edición no es del flujo: decide el host");

  const derivada = JSON.parse((await run({ file_path: join(data.root, ".Nilo", "work", "index.json") })).stdout).hookSpecificOutput;
  assert.equal(derivada.permissionDecision, "deny");
  assert.match(derivada.permissionDecisionReason, /^Nilo: .*nilo work:add/);

  const evidencia = await run({ file_path: join(data.root, ".Nilo", "runtime", "evidence", "nota.txt") });
  assert.equal(evidencia.stdout, "", "lo que redacta un agente en .Nilo/ lo decide el host (I1, 21.1.0)");
  for (const area of [["scm", "HEAD"], ["hooks", "claude-write-gate.mjs"], ["runtime", "claims", "X.json"], ["config.json"]]) {
    const cli = JSON.parse((await run({ file_path: join(data.root, ".Nilo", ...area) })).stdout).hookSpecificOutput;
    assert.equal(cli.permissionDecision, "deny", area.join("/"));
    assert.match(cli.permissionDecisionReason, /^Nilo: .*sólo cambia con nilo /, area.join("/"));
  }

  // El almacén de trabajo y su diario sólo cambian con sus comandos (I2, 10.0.0): Edit y Write se niegan con la vía.
  for (const store of [["queue", "fixture", "units", "u.json"], ["queue", "fixture", "initiative.json"], ["queue", "fixture", "human-gate.json"],
    ["history", "fixture", "units", "u.json"], ["journal", "fixture.jsonl"]]) {
    for (const tool of ["Edit", "Write"]) {
      const verdict = await new Promise((resolve) => {
        const child = execFile(process.execPath, [gate], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
        child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, cwd: data.root, tool_input: { file_path: join(data.root, ".Nilo", "work", ...store) } }));
      });
      const decision = JSON.parse(verdict.stdout).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny", `${tool} ${store.join("/")}`);
      assert.match(decision.permissionDecisionReason, /^Nilo: .*almacén de trabajo.*nilo work:update.*\.Nilo\/runtime\/planning\//);
    }
  }
  const draft = await run({ file_path: join(data.root, ".Nilo", "runtime", "planning", "unit.json") });
  assert.equal(draft.stdout, "", "el --from se redacta fuera del almacén");

  // Fuera del proyecto no se escribe (L2, 11.0.0): sin units ni claims, que antes era «allow», Edit y Write se niegan.
  for (const tool of ["Edit", "Write"]) {
    for (const target of [join(dirname(data.root), "otro-servicio", "src", "x.mjs"), join(data.root, "..", "otro-servicio", "x.mjs")]) {
      const verdict = await new Promise((resolve) => {
        const child = execFile(process.execPath, [gate], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
        child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, cwd: data.root, tool_input: { file_path: target } }));
      });
      const decision = JSON.parse(verdict.stdout).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny", `${tool} ${target}`);
      assert.match(decision.permissionDecisionReason, /^Nilo: WRITE-OUTSIDE-PROJECT: .*una unit sólo escribe/);
    }
  }

  // Sin ruta que evaluar no hay nada que decidir: callar es más honesto que
  // inventar un veredicto.
  const vacio = await run({});
  assert.equal(vacio.error, null);
  assert.equal(vacio.stdout, "");
});

// L1 (9.0.0): los dos hooks como los ejecuta Claude dentro de un subagente. El
// PostToolUse de Bash liga a su agent_id el claim que acaba de tomar, y con eso
// el gate le deja escribir fuera de su write-set extendiendo su reserva, y le
// niega al orchestrator lo reservado.
test("el hook de claim liga el claim al subagente y el gate extiende su reserva con su agent_id", async (t) => {
  const data = await fixture("gate-reserva"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-GATE", goal: "Unit cuyo developer escribe fuera de su write-set",
    risk: "medium", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const { item } = await getWorkItem(data.root, "UNIT-GATE");
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-GATE", owner: "dev-gate", role: item.assigned_role ?? "developer", ttlSeconds: 300 });
  const hook = (file, input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [join(data.root, ".Nilo", "hooks", file)], { cwd: data.root }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify({ cwd: data.root, session_id: "S", ...input }));
  });
  const bash = { hook_event_name: "PostToolUse", tool_name: "Bash", agent_id: "ag-gate",
    tool_input: { command: "nilo claim --id UNIT-GATE --owner dev-gate --role developer" }, tool_response: { stdout: JSON.stringify(claim), stderr: "" } };
  assert.equal((await hook("claude-claim-hook.mjs", { ...bash, tool_input: { command: "git status" } })).error, null, "otro Bash sale sin arrancar Nilo");
  assert.equal((await hook("claude-claim-hook.mjs", bash)).error, null);
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "claims", "UNIT-GATE.json"), "utf8")).agent_id, "ag-gate");

  const edita = async (path, agentId) => {
    const { stdout } = await hook("claude-write-gate.mjs", { hook_event_name: "PreToolUse", tool_name: "Edit",
      ...(agentId ? { agent_id: agentId } : {}), tool_input: { file_path: join(data.root, path) } });
    return stdout ? JSON.parse(stdout).hookSpecificOutput : null;
  };
  assert.equal(await edita("docs/guia.md", "ag-gate"), null, "dentro de su reserva: decide el host");
  // La extensión se le cuenta al agente como contexto, sin aprobar la herramienta (C4, 21.0.0).
  const extension = await edita("src/app.mjs", "ag-gate");
  assert.equal(extension.permissionDecision, undefined);
  assert.equal(extension.hookEventName, "PreToolUse");
  assert.match(extension.additionalContext, /^Nilo: .*se suma a la reserva de UNIT-GATE/);
  const reserva = JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "reservations", "UNIT-GATE.json"), "utf8"));
  assert.deepEqual(reserva.extensions.map((entry) => [entry.path, entry.agent_id]), [["src/app.mjs", "ag-gate"]]);
  const orchestrator = await edita("src/app.mjs", null);
  assert.equal(orchestrator.permissionDecision, "deny");
  assert.match(orchestrator.permissionDecisionReason, /^Nilo: src\/app\.mjs está en la reserva de UNIT-GATE/);

  // L3: el subagente termina sin entregar. SubagentStop suelta su claim, la unit
  // vuelve a su estado y la reserva se apaga con sus extensiones.
  assert.equal((await hook("claude-subagent-hook.mjs", { hook_event_name: "SubagentStop", agent_id: "ag-gate", agent_type: "nilo-developer" })).error, null);
  assert.equal((await getWorkItem(data.root, "UNIT-GATE")).item.status, "READY");
  await assert.rejects(readFile(join(data.root, ".Nilo", "runtime", "claims", "UNIT-GATE.json"), "utf8"), /ENOENT/);
  assert.equal(await edita("src/app.mjs", null), null);
});

// La familia del fallo (C4, 21.0.0): ningún hook de Nilo concede permisos del host.
// Las denegaciones de Nilo sí valen; un «allow» suyo sustituiría la decisión del propietario.
test("ninguna plantilla de hook de Nilo emite permissionDecision allow", async () => {
  const { readdir } = await import("node:fs/promises");
  const directory = fileURLToPath(new URL("../templates/nilo/", import.meta.url));
  const hooks = (await readdir(directory)).filter((name) => name.endsWith(".mjs"));
  assert.ok(hooks.length >= 5, "se recorren las plantillas de hooks");
  for (const name of hooks) {
    const source = await readFile(join(directory, name), "utf8");
    assert.doesNotMatch(source, /permissionDecision["']?s*:s*["'](?:allow|ask)["']/, name);
  }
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

// P1 (8.0.0): ningún comando de Nilo decide si el código está bien; preguntar
// por ellos sólo detiene el flujo. Una regla los cubre todos, también los que
// la CLI añada después, y no hay lista que se desincronice.
test("el sync autoriza todos los comandos de Nilo con una sola regla", async (t) => {
  const data = await fixture("permisos"); t.after(data.cleanup);
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  const allow = (await settingsOf(data.root)).permissions.allow;
  // Una regla por herramienta de shell (1.3.0): en Windows sin Git Bash los comandos van por PowerShell.
  assert.deepEqual(allow.filter((rule) => /^(Bash|PowerShell)\(nilo/.test(rule)), ["Bash(nilo:*)", "PowerShell(nilo *)"]);
  assert.deepEqual(applied.permissions, { rule: NILO_RULE, rules: [...NILO_RULES], deny: [...REMOTE_SHELL_DENY] });
  // Ninguna sesión trabaja sobre otra máquina por ssh (X1, 22.0.0).
  assert.deepEqual((await settingsOf(data.root)).permissions.deny, [...REMOTE_SHELL_DENY]);
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  const commands = [...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]);
  assert.ok(commands.length > 100, "la ayuda lista los comandos");
  // Lo que antes preguntaba siempre queda cubierto por la misma regla.
  for (const command of ["init", "upgrade", "quality:approve", "execution:approve", "finding:accept-limitation", "work:update", ...commands]) {
    assert.ok(`nilo ${command}`.startsWith(NILO_RULE.slice("Bash(".length, -":*)".length)), `nilo ${command} pediría permiso`);
  }
});

// La configuración de .claude es del propietario también en sus permisos; las
// reglas por comando que escribieron versiones anteriores eran de Nilo.
test("el sync conserva los permisos ajenos, quita las reglas por comando anteriores y no se duplica", async (t) => {
  const data = await fixture("permisos-ajenos"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  await writeFile(join(data.root, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { allow: ["Bash(git status)", "Bash(nilo next:*)", "Bash(nilo next)", "Bash(nilo code:run:audit:*)"], deny: ["Bash(rm:*)"] } }), "utf8");

  await syncAgentIntegration({ project: data.root, apply: true });
  const repetido = await syncAgentIntegration({ project: data.root, apply: true });
  const allow = (await settingsOf(data.root)).permissions.allow;
  assert.deepEqual(allow, ["Bash(git status)", ...NILO_RULES]);
  assert.deepEqual((await settingsOf(data.root)).permissions.deny, ["Bash(rm:*)", ...REMOTE_SHELL_DENY], "lo ajeno se conserva y las de Nilo no se duplican");
  assert.equal(repetido.status, "configured");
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
  const cache = join(data.root, ".Nilo", "runtime", "context", `hook-${safeSessionName("sesion-x1")}.json`);
  await rm(cache, { force: true });
  await mkdir(cache, { recursive: true });
  const turno = await hook("UserPromptSubmit");
  assert.match(turno, /manda este payload/);
  assert.match(await hook("UserPromptSubmit"), /manda este payload/, "sin caché escrita no puede decir 'sin cambios'");
  // Sin session_id no hay caché que valga: completo.
  assert.match(await hook("UserPromptSubmit", { session_id: undefined }), /manda este payload/);
});

// S2 (9.0.0): el estado llega también cuando un subagente devuelve, a mitad del
// turno del orchestrator. El contexto de SubagentStop va al subagente; el que
// llega a la sesión padre es el de PostToolUse sobre la herramienta Agent.
test("cuando un subagente devuelve, el hook reinyecta lo que cambió en la sesión del orchestrator", async (t) => {
  const data = await fixture("subagente"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const settings = await settingsOf(data.root);
  const [agente] = settings.hooks.PostToolUse.filter((entry) => /claude-context-hook\.mjs/.test(handlerOf(entry.hooks[0])));
  assert.equal(agente.matcher, "Agent|Task");
  assert.ok(agente.hooks[0].timeout * 1000 > NEXT_TIME_BUDGET_MS, "Claude Code no corta el hook antes de que venza el presupuesto de next");
  assert.equal(settings.hooks.SubagentStop.filter((entry) => /claude-context-hook\.mjs/.test(handlerOf(entry.hooks[0]))).length, 0,
    "el contexto de SubagentStop continuaría al subagente, no llega al orchestrator");

  const hook = await hookRunner(data.root);
  await hook("SessionStart");
  const devuelto = { tool_name: "Agent", tool_response: { status: "completed" } };
  assert.match(await hook("PostToolUse", devuelto), /^estado Nilo sin cambios/);
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-SUB", goal: "Unit que el subagente deja cambiada",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const cambio = await hook("PostToolUse", devuelto);
  assert.match(cambio, /cambio="si"/);
  assert.match(cambio, /"unit_id":"UNIT-SUB"/);
});

/** El hook de contexto ejecutado como Claude Code, con su salida entera. */
function runContextHook(root, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root }, (error, stdout) => {
      assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
      resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify({ cwd: root, session_id: "sesion-s2", ...input }));
  });
}

test("si next falla, el hook lo dice con su causa en vez de callar, y el turno siguiente llega completo", async (t) => {
  const data = await fixture("next-falla"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const config = join(data.root, ".Nilo", "config.json");
  const original = await readFile(config, "utf8");
  await writeFile(config, "{ roto", "utf8");
  for (const event of ["SessionStart", "UserPromptSubmit", "PostToolUse", "PreCompact"]) {
    const output = await runContextHook(data.root, { hook_event_name: event });
    assert.equal(output.hookSpecificOutput.hookEventName, event);
    assert.match(output.hookSpecificOutput.additionalContext, /<nilo-estado-no-disponible>/, `${event} calló el fallo`);
    assert.match(output.hookSpecificOutput.additionalContext, /nilo next terminó con código [1-9]/);
    assert.match(output.systemMessage, /^Nilo: no se pudo recalcular el estado/);
  }
  await writeFile(config, original, "utf8");
  const recuperado = await runContextHook(data.root, { hook_event_name: "UserPromptSubmit" });
  assert.match(recuperado.hookSpecificOutput.additionalContext, /nilo-estado-autoritativo/, "tras un fallo no hay 'sin cambios' que decir");
});

test("si next pasa su presupuesto, el hook lo corta y lo dice", async (t) => {
  const data = await fixture("next-tarda"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const handler = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");
  const source = await readFile(handler, "utf8");
  assert.ok(source.includes(`Number("${NEXT_TIME_BUDGET_MS}")`), "el sync fija el presupuesto de Nilo en el hook");
  // Un presupuesto que ningún next cumple: es lo que ve el hook cuando next tarda.
  await writeFile(handler, source.replace(`Number("${NEXT_TIME_BUDGET_MS}")`, 'Number("1")'), "utf8");
  const output = await runContextHook(data.root, { hook_event_name: "UserPromptSubmit" });
  assert.match(output.hookSpecificOutput.additionalContext, /nilo next no respondió en 0\.001 s, su presupuesto/);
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
  assert.equal(estado.session.note, undefined);
  assert.equal(estado.session.used_pct, 1);
  // De cada árbol por reestructurar, cuántas declaraciones le faltan; cuáles, en el completo.
  assert.deepEqual(estado.restructure, JSON.parse(completo).restructure.map(({ errors, ...entry }) => ({ ...entry, missing: errors.length })));
  const ahorro = 1 - Buffer.byteLength(compacto) / Buffer.byteLength(completo);
  // 0,39 desde 8.0.0: el completo perdió `active.awaiting_owner: null`, que el
  // compacto ya podaba, y el cociente bajó de ~0,404 a ~0,396 sin que el
  // compacto creciera un byte.
  // 0,37 desde 9.0.0: el completo perdió `active.execution_window` (la ventana de
  // propuesta y aprobación que 9.0.0 retira), que el compacto ya podaba: el
  // cociente bajó a ~0,379 sin que el compacto creciera un byte.
  // 0,33 desde 15.0.0 (C1): el completo perdió los umbrales del relevo y su
  // política (`session.prepare_handoff_pct`, `hand_off_pct`, `action`, `advice`),
  // que el compacto ya resumía: el cociente bajó a ~0,35 sin que el compacto creciera.
  assert.ok(ahorro >= 0.33, `el compacto sólo ahorra ${Math.round(ahorro * 100)}% (${Buffer.byteLength(compacto)} de ${Buffer.byteLength(completo)} bytes)`);
  // --full anula el modo agente.
  const forzado = execFileSync(process.execPath, [cli, "next", "--project", data.root, "--full"],
    { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  assert.ok(JSON.parse(forzado).authority);
});

// M4 (17.0.0): el índice y el servidor MCP se retiran. El sync quita lo que
// dejaron versiones anteriores (el hook de edición, la habilitación y la entrada
// de .mcp.json) y conserva lo ajeno.
test("el sync quita el hook del índice y el servidor MCP que dejaron versiones anteriores, y conserva lo ajeno", async (t) => {
  const data = await fixture("sin-indice"); t.after(data.cleanup);
  await mkdir(join(data.root, ".claude"), { recursive: true });
  const indexHook = { matcher: "Edit|Write|NotebookEdit", hooks: [{ type: "command", command: `"node" "${join(data.root, ".Nilo", "hooks", "claude-index-hook.mjs")}"` }] };
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify({ enabledMcpjsonServers: ["otro", "nilo"],
    hooks: { PostToolUse: [indexHook, { matcher: "Edit", hooks: [{ type: "command", command: "echo mio" }] }] } }), "utf8");
  await writeFile(join(data.root, ".mcp.json"), JSON.stringify({ mcpServers: { otro: { command: "otro" }, nilo: { command: "node", args: ["nilo", "mcp"] } } }), "utf8");

  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(applied.mcp_server_removed, true);
  assert.ok(!applied.events.some((entry) => entry.event === "PostToolUse" && entry.matcher === "Edit|Write|NotebookEdit"), "no hay hook de índice");
  assert.equal(applied.handlers.index, undefined);
  const local = await settingsOf(data.root);
  assert.deepEqual(local.enabledMcpjsonServers, ["otro"]);
  assert.ok(!JSON.stringify(local.hooks).includes("claude-index-hook"));
  assert.ok(local.hooks.PostToolUse.some((entry) => handlerOf(entry.hooks[0]) === "echo mio"), "el hook del propietario se queda");
  assert.deepEqual(JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8")), { mcpServers: { otro: { command: "otro" } } });

  // Un .mcp.json que sólo tenía el servidor de Nilo desaparece.
  await writeFile(join(data.root, ".mcp.json"), JSON.stringify({ mcpServers: { nilo: { command: "node" } } }), "utf8");
  await syncAgentIntegration({ project: data.root, apply: true });
  await assert.rejects(() => readFile(join(data.root, ".mcp.json"), "utf8"));
  assert.equal((await syncAgentIntegration({ project: data.root, apply: true })).mcp_server_removed, false);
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
  assert.equal(local.enabledMcpjsonServers, undefined, "Nilo no registra servidor MCP desde 17.0.0");
  assert.equal(local.env.NILO_AGENT, "1");
  assert.deepEqual(local.permissions.allow, [...NILO_RULES], "la regla por comando que dejó la versión anterior no se arrastra");
  await assert.rejects(() => readFile(join(data.root, ".mcp.json"), "utf8"), "sin servidor MCP no hay .mcp.json");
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
  assert.deepEqual((await settingsOf(data.root)).enabledMcpjsonServers, ["otro"]);
  // Un segundo sync no guarda la de Nilo como «anterior».
  await syncAgentIntegration({ project: data.root, apply: true });

  const { removeAgentIntegration } = await import("#agents/hooks");
  const removed = await removeAgentIntegration({ project: data.root, apply: true });
  assert.equal(removed.statusline_restored, true);
  assert.deepEqual(await settingsOf(data.root), { statusLine: mine, enabledMcpjsonServers: ["otro"], permissions: { allow: ["Bash(ls)"] } });
  assert.deepEqual(JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8")), { mcpServers: { otro: { command: "otro" } } });
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "runtime", "agents", "integration.json"), "utf8"));
});

// En Windows sin Git Bash, Claude Code corre los hooks y la statusline en PowerShell, y la shell de
// los agentes es su herramienta PowerShell (1.3.0). La línea `"node.exe" "hook.mjs"` no es válida en
// PowerShell: ningún hook de Nilo llegaba a correr y ninguna guarda veía los comandos.
test("cada hook de Claude Code corre sin shell, cada guarda de shell ve Bash y PowerShell y la statusline vale en las dos shells", async (t) => {
  const data = await fixture("shells"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const settings = await settingsOf(data.root);
  const entries = Object.values(settings.hooks).flat();
  assert.ok(entries.length > 5);
  for (const entry of entries) {
    for (const hook of entry.hooks) {
      assert.equal(hook.command, process.execPath, `${handlerOf(hook)}: el ejecutable solo, sin comillas`);
      assert.equal(hook.args.length, 1);
      assert.ok(existsSync(hook.args[0]), hook.args[0]);
    }
    if (/\bBash\b/.test(entry.matcher ?? "")) assert.match(entry.matcher, /\bPowerShell\b/, `${entry.matcher} deja fuera la shell de Windows`);
  }
  const [context] = settings.hooks.SessionStart.filter((entry) => /claude-context-hook\.mjs/.test(handlerOf(entry.hooks[0])));
  const direct = spawnSync(context.hooks[0].command, context.hooks[0].args, { cwd: data.root, input: "{}", encoding: "utf8", shell: false });
  assert.equal(direct.error, undefined, "exec form: Claude Code lo lanza sin shell");
  assert.equal(direct.status, 0, direct.stderr);

  const statusline = join(data.root, ".Nilo", "hooks", "claude-statusline.mjs");
  assert.equal(statuslineCommand(statusline, { platform: "win32", runtime: String.raw`C:\Program Files\nodejs\node.exe` }), `node '${statusline}'`);
  assert.equal(statuslineCommand(statusline, { platform: "win32", runtime: String.raw`C:\nodejs\node.exe` }), `C:/nodejs/node.exe '${statusline}'`);
  assert.equal(statuslineCommand(statusline, { platform: "linux", runtime: "/usr/bin/node" }), `"/usr/bin/node" "${statusline}"`);
  if (process.platform === "win32" && spawnSync("powershell", ["-NoProfile", "-Command", "exit 0"]).status === 0) {
    const powershell = (command) => spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], { cwd: data.root, input: "{}", encoding: "utf8" });
    assert.notEqual(powershell(`"${process.execPath}" "${statusline}"`).status, 0, "la línea anterior no es válida en PowerShell");
    const local = powershell(settings.statusLine.command);
    assert.equal(local.status, 0, local.stderr);
    const bash = [String.raw`C:\Program Files\Git\bin\bash.exe`].find((path) => existsSync(path));
    if (bash) assert.equal(spawnSync(bash, ["-c", settings.statusLine.command], { cwd: data.root, input: "{}", encoding: "utf8" }).status, 0, "y en Git Bash");
  }
});
