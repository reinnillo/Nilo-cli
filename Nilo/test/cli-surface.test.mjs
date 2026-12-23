import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkCliCommand } from "#cli/arguments";
import { usageEntries } from "#cli/usage";

/**
 * La ayuda y el parser son dos listas de flags (5.18.0, L1).
 *
 * `usageContracts` lee de la ayuda qué flags existen y cuáles son obligatorios;
 * `parseArgs` decide cuáles acepta, rama a rama. Nada las contrastaba, y #32 fue
 * justo eso: `--diff-project` estaba documentado y `parseArgs` lo rechazaba.
 * Aquí se comprueban en los dos sentidos: cada flag de cada uso lo acepta el
 * parser, y cada rama del parser es un flag de algún uso o de la lista de abajo,
 * que dice por qué no lo es.
 */

const NOT_IN_USAGE = Object.freeze({
  "--daily": "retirado en 1.3.0: se lee para dar AUTONOMY-SCHEDULE-RETIRED",
  "--zone": "retirado en 1.3.0: se lee para dar AUTONOMY-SCHEDULE-RETIRED",
  "--help": "global: cualquier comando imprime la ayuda",
  "--json-errors": "global: cambia el formato de los errores, documentado en la sección de errores",
  "--renew-claim": "retirado en 8.0.0 sin efecto: el hook de contexto de 7.x lo pasa en cada turno hasta que upgrade lo resincroniza",
  "--human-gate": "retirado en 8.0.0: el parser lo rechaza y nombra human-gate:add",
  "--without-runner": "retirado en 8.0.0: el parser lo rechaza y nombra el carril de host del contrato de la unit",
  "--block-audit": "retirado en 9.0.0: el parser lo rechaza, todo bloque se audita entero",
  "--diff-project": "retirado en 11.0.0: el parser lo rechaza, la auditoría juzga el diff del proyecto",
  "--skill-decision": "retirado en 13.0.0: el parser lo rechaza, las skills son del proveedor",
  "--skill-reason": "retirado en 13.0.0: el parser lo rechaza, las skills son del proveedor",
  "--skill-id": "retirado en 13.0.0: el parser lo rechaza, las skills son del proveedor",
  "--image": "retirado en 13.0.0: el parser lo rechaza, no hay runner Docker",
  "--extra-mount": "retirado en 13.0.0: el parser lo rechaza, no hay runner Docker",
  "--rebuild": "retirado en 17.0.0: el parser lo rechaza, no hay índice del proyecto",
  "--max-files": "retirado en 17.0.0: el parser lo rechaza, no hay índice del proyecto",
  "--max-file-bytes": "retirado en 17.0.0: el parser lo rechaza, no hay índice del proyecto",
  "--limit": "retirado en 17.0.0: el parser lo rechaza, no hay índice del proyecto",
  "--scratch": "retirado en 13.0.0: el parser lo rechaza, no hay runner Docker",
  "--ecosystem-id": "retirado en 16.0.0: el parser lo rechaza, hay un solo modo",
  "--governance-root": "retirado en 16.0.0: el parser lo rechaza, hay un solo modo",
  "--planning-context": "retirado en 20.0.0: el parser lo rechaza, planifica la sesión del orchestrator",
  "--session": "retirado en 9.0.0 (A1): la ubicación lo rechaza con UNIT-PLACEMENT-SESSION-RETIRED y la forma nueva",
  "--session-title": "retirado en 9.0.0 (A1): la ubicación lo rechaza con UNIT-PLACEMENT-SESSION-RETIRED y la forma nueva",
  "--session-goal": "retirado en 9.0.0 (A1): la ubicación lo rechaza con UNIT-PLACEMENT-SESSION-RETIRED y la forma nueva",
  "--repo": "no lo usa ningún comando; quitarlo cambia la CLI publicada y lo decide el propietario",
  "--docs-profile": "retirado en 18.0.0: el parser lo rechaza, la instalación no siembra plantillas de documentos",
  "--record": "retirado en 18.0.0: el parser lo rechaza, project:explore salió con la exploración",
});

async function parserFlags() {
  const source = await readFile(new URL("../src/cli/arguments.mjs", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("function parseArgs("), source.indexOf("export function checkCliCommand("));
  const booleans = source.slice(source.indexOf("const BOOLEAN_FLAGS"), source.indexOf("});", source.indexOf("const BOOLEAN_FLAGS")));
  return new Set([...[...body.matchAll(/arg === "(--[a-z0-9-]+)"/g)].map((match) => match[1]),
    ...[...booleans.matchAll(/"(--[a-z0-9-]+)"/g)].map((match) => match[1])]);
}

test("cada flag de cada uso de la ayuda lo acepta el parser (#32)", () => {
  const rejected = [];
  for (const { name, syntax } of usageEntries()) {
    const tokens = syntax.replace(/[[\]()]/g, " ").split(/\s+/).filter(Boolean);
    tokens.forEach((token, index) => {
      if (!/^--[a-z0-9-]+$/.test(token)) return;
      const value = tokens[index + 1] && !tokens[index + 1].startsWith("--") ? ["VALOR"] : [];
      const unknown = checkCliCommand(["nilo", name, token, ...value].join(" ")).errors
        .filter((error) => error === `Argumento desconocido: ${token}`);
      if (unknown.length) rejected.push(`${name} ${token}`);
    });
  }
  assert.deepEqual(rejected, [], "la ayuda documenta flags que el parser rechaza");
});

test("cada flag que acepta el parser está en algún uso de la ayuda o en la lista con su motivo", async () => {
  const documented = new Set(usageEntries().flatMap(({ syntax }) => [...syntax.matchAll(/--[a-z0-9-]+/g)].map((match) => match[0])));
  const parsed = await parserFlags();
  const undocumented = [...parsed].filter((flag) => !documented.has(flag) && !Object.hasOwn(NOT_IN_USAGE, flag)).sort();
  assert.deepEqual(undocumented, [], "el parser acepta flags que ninguna línea de uso documenta");
  const stale = Object.keys(NOT_IN_USAGE).filter((flag) => !parsed.has(flag) || documented.has(flag));
  assert.deepEqual(stale, [], "la lista de excepciones nombra flags que ya no lo son");
});

test("la sintaxis de un comando sigue en sus líneas de continuación, y la prosa no cuenta", () => {
  const syntax = (name) => usageEntries().filter((entry) => entry.name === name).map((entry) => entry.syntax).join(" | ");
  assert.match(syntax("quality:validation:add"), /--apply/);
  assert.match(syntax("work:add"), /--safe-test COMMAND/, "--safe-test está en la última línea de continuación de work:add");
  assert.match(syntax("delegation:add"), /\[--model ID\]/, "--model está en la línea de continuación de delegation:add");
  assert.doesNotMatch(syntax("delegation:add"), /debe coincidir/, "la frase que empieza por --model es prosa");
  assert.equal(checkCliCommand("nilo quality:validation:add --id V --category unit --scope . --command X").ok, false, "sin --apply falta un obligatorio");
  assert.equal(checkCliCommand("nilo quality:validation:add --id V --category unit --scope . --command X --apply").ok, true);
});

// E1 (9.0.0): los comandos de la unit corren por su carril sin propuesta ni
// aprobación. Lo retirado no aparece en la ayuda y, si se invoca, dice qué lo
// reemplaza en vez de "Comando desconocido".
test("los comandos de propuestas y aprobaciones se retiraron en 9.0.0 y dicen su reemplazo", () => {
  const cli = new URL("../bin/nilo.mjs", import.meta.url);
  const help = spawnSync(process.execPath, [fileURLToPath(cli), "help", "--all"], { encoding: "utf8" }).stdout;
  const replacement = { "execution:plan": /code:block:audit.*validaciones del proyecto/, "execution:approve": /no hay aprobaciones/,
    "execution:rebind": /no hay aprobaciones/, "execution:run": /code:block:audit.*validaciones del proyecto/, "quality:approve": /no hay aprobaciones.*nilo code:block:audit/,
    "test:postgres:provision": /en su propio comando/, "test:postgres:release": /en su propio comando/,
    "code:run:audit": /se audita con su bloque: nilo code:block:audit --block/ };
  for (const [command, use] of Object.entries(replacement)) {
    assert.doesNotMatch(help, new RegExp(`nilo ${command}\b`), `${command} sigue en la ayuda`);
    const result = spawnSync(process.execPath, [fileURLToPath(cli), command], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${command} se retiró en 9\.0\.0: .*`), command);
    assert.match(result.stderr, use, command);
  }
});

// L4 (11.0.0): una unit sólo escribe en su repo, así que no hay candidato que medir en otro.
test("--diff-project se retiró en 11.0.0 y dice que la auditoría juzga el diff de la instalación", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /--diff-project/);
  const result = spawnSync(process.execPath, [cli, "next", "--diff-project", "../otro"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--diff-project se retiró en 11\.0\.0: .*diff de la instalación/);
});

// C2 (12.0.0) y 15.0.0: el relevo y sus comandos se retiraron; el parte es nilo report.
test("relay:watch, relay:status, relay:stop, relay:hook, relay:report y agents:sessions se retiraron y dicen su vía", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /relay:|agents:sessions/);
  assert.match(help, /nilo report \[--project PATH\]/);
  assert.match(help, /nilo autonomy:hook \[--project PATH\]/);
  const retired = (command) => spawnSync(process.execPath, [cli, command], { encoding: "utf8" });
  assert.match(retired("relay:watch").stderr, /relay:watch se retiró en 12\.0\.0: .*no hay relevo/);
  for (const command of ["relay:status", "relay:stop", "agents:sessions"]) {
    const result = retired(command);
    assert.notEqual(result.status, 0, command);
    assert.match(result.stderr, new RegExp(`${command} se retiró en 15\\.0\\.0: no hay relevo`), command);
  }
  assert.match(retired("relay:report").stderr, /relay:report se retiró en 15\.0\.0: el parte de ausencia es nilo report/);
  assert.match(retired("relay:hook").stderr, /relay:hook se retiró en 15\.0\.0: .*nilo autonomy:hook/);
});

// M4 (17.0.0): el índice del proyecto y el servidor MCP salen; la memoria del proyecto los sustituye.
test("index, find, outline, related, where, mcp y sus flags se retiraron en 17.0.0 y dicen que la memoria los sustituye", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /^ {2}nilo (?:index|find|outline|related|where|mcp)\b|--rebuild|--max-files|--max-file-bytes|--limit/m);
  for (const args of [["index"], ["find", "x"], ["outline", "src/a.mjs"], ["related", "src/a.mjs"], ["where", "x"], ["mcp"],
    ["next", "--rebuild"], ["next", "--max-files", "1"], ["next", "--max-file-bytes", "1"], ["next", "--limit", "1"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /se retiró en 17\.0\.0: .*memoria del proyecto .*nilo memory:add/, args.join(" "));
  }
});

// U1 (16.0.0): hay un solo modo; no hay localizador de ecosistema ni servicios que listar.
test("knowledge:init, ecosystem:services y sus flags se retiraron en 16.0.0 y dicen que hay una instalación por raíz", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /knowledge:init|ecosystem:services|--ecosystem-id|--governance-root|standalone\|ecosystem/);
  for (const args of [["knowledge:init"], ["ecosystem:services"], ["next", "--ecosystem-id", "x"], ["next", "--governance-root", "x"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /se retiró en 16\.0\.0: hay un solo modo: una instalación por raíz de trabajo/, args.join(" "));
  }
});

// U4 (16.0.0): una instalación por raíz de trabajo; no hay otro servicio al que pedir.
test("las peticiones entre servicios se retiraron en 16.0.0 y dicen que lo de otro repo es una unit de la instalación", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /request:/);
  for (const command of ["request:send", "request:show", "request:list", "request:accept", "request:reject", "request:complete",
    "request:cancel", "request:wait", "request:verify", "request:hook"]) {
    const result = spawnSync(process.execPath, [cli, command], { encoding: "utf8" });
    assert.notEqual(result.status, 0, command);
    assert.match(result.stderr, new RegExp(`${command} se retiró en 16\\.0\\.0: .*unit de la misma instalación.*nilo work:add`), command);
  }
});

// E3 (9.0.0): una categoría sin validación no detiene nada, así que no hay
// excepción que pedir; owner:waive (8.0.0) tampoco apunta ya a ella.
test("quality:waive se retiró en 9.0.0 y owner:waive deja de apuntar a él", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /quality:waive/);
  const waive = spawnSync(process.execPath, [cli, "quality:waive"], { encoding: "utf8" });
  assert.notEqual(waive.status, 0);
  assert.match(waive.stderr, /quality:waive se retiró en 9\.0\.0: .*no detiene la unit.*seguimiento/);
  const owner = spawnSync(process.execPath, [cli, "owner:waive"], { encoding: "utf8" });
  assert.match(owner.stderr, /owner:waive se retiró en 8\.0\.0: /);
  assert.doesNotMatch(owner.stderr, /quality:waive/);
});

// 13.0.0: lo que el flujo no llamaba se retira. Cada comando sale de la ayuda y, si se invoca, dice la versión y
// lo que lo reemplaza.
const RETIRED_13 = Object.freeze({
  "quality:plan": /code:block:audit/, "quality:run": /code:block:audit/,
  "connectors:register": /credenciales/, "connectors:approve": /credenciales/, "connectors:revoke": /credenciales/,
  "connectors:list": /credenciales/, "connectors:doctor": /credenciales/,
  "skills:request": /del proveedor/, "skills:register": /del proveedor/, "skills:approve": /del proveedor/,
  "skills:install": /del proveedor/, "skills:list": /del proveedor/, "skills:doctor": /del proveedor/,
  ...Object.fromEntries(["init", "upgrade", "submit", "run", "watch", "list", "inspect", "review", "update", "doctor"]
    .map((name) => [`storage:${name}`, /finding:add/])),
  "logs:discover": /finding:add/, "logs:request": /finding:add/,
  "usage:import": /nilo metrics/, "usage:report": /nilo metrics/,
  dashboard: /nilo view/, "status:consumer": /nilo next/,
  "legacy:migrate": /nilo upgrade --apply/, "legacy:migrate:rollback": /nilo upgrade:rollback/, "agents:sync": /nilo upgrade --apply/,
  "finding:attest-evidence": /restaura el fichero/, "work:migrate": /nilo upgrade --apply/, "history:migrate": /nilo upgrade --apply/,
  "work:placement": /nilo work:review/,
  isolation: /en el host/, "tools:ensure": /en el host/, "tools:status": /en el host/, "quality:runner:configure": /en el host/,
  "execution:doctor": /en el host/,
  setup: /nilo init/, "setup:plan": /nilo init/, "setup:apply": /nilo init/,
});

test("cada comando retirado en 13.0.0 sale de la ayuda y responde con la versión y su reemplazo", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  for (const [command, use] of Object.entries(RETIRED_13)) {
    assert.doesNotMatch(help, new RegExp(`nilo ${command}(\\s|$)`, "m"), `${command} sigue en la ayuda`);
    const result = spawnSync(process.execPath, [cli, command], { encoding: "utf8" });
    assert.notEqual(result.status, 0, command);
    assert.match(result.stderr, new RegExp(`${command} se retiró en 13\\.0\\.0: `), command);
    assert.match(result.stderr, use, command);
  }
});

// F2 (18.0.0): la exploración sustituye a leer manifiestos y sembrar plantillas.
test("project:explore, docs:ensure y --docs-profile se retiraron en 18.0.0 y dicen que los sustituye la exploración", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  for (const args of [["project:explore"], ["docs:ensure"], ["init", "--docs-profile", "minimal"], ["init", "--record"]]) {
    if (!args[0].startsWith("init")) assert.doesNotMatch(help, new RegExp(`nilo ${args[0]}\b`), `${args[0]} sigue en la ayuda`);
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /se retiró en 18\.0\.0: .*nilo explore/, args.join(" "));
  }
});
