import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMMAND_GROUPS, helpFor, shortHelp, unknownArgument, unknownCommand } from "#cli/help";
import { help, usageEntries } from "#cli/usage";
import { checkCliCommand } from "#cli/arguments";

/** TR2 (1.7.3): la ayuda corta cabe en una pantalla, cada comando explica sólo lo suyo y un error de tecleo dice el bueno. */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const run = (...args) => { const { stdout, stderr, status } = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" }); return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), status }; };
const commands = [...new Set(usageEntries().map((entry) => entry.name))];

test("la ayuda corta cabe en 40 líneas de 80 columnas y es la de nilo, nilo help y nilo --help", () => {
  const lines = shortHelp().split("\n");
  assert.ok(lines.length <= 40, `${lines.length} líneas`);
  for (const line of lines) assert.ok([...line].length <= 80, line);
  for (const args of [[], ["help"], ["--help"]]) assert.equal(run(...args).stdout, shortHelp().trimEnd(), args.join(" "));
  assert.equal(run("help", "--all").stdout, help.trimEnd());
});

test("todo comando de la ayuda está en un solo grupo, y ningún grupo nombra uno que no existe", () => {
  const grouped = Object.values(COMMAND_GROUPS).flat();
  assert.deepEqual([...grouped].sort(), [...commands].sort());
  for (const [group, names] of Object.entries(COMMAND_GROUPS)) for (const name of names) assert.match(helpFor(group), new RegExp(`^  ${name}( |$)`, "m"));
});

test("la de un comando es todo su uso, dice qué hace y no trae lo de otro", () => {
  for (const name of commands) {
    const text = helpFor(name);
    const usage = text.split("\n").filter((line) => line.startsWith("nilo "));
    assert.equal(usage.length, usageEntries().filter((entry) => entry.name === name).length, name);
    assert.ok(usage.every((line) => line.split(" ")[1] === name), name);
    assert.ok(text.split("\n").some((line) => /^ {2}[^\s[(-]/.test(line)), `${name} no dice qué hace`);
  }
  // Todas caben en 3.000 caracteres (MT1, 1.8.0): lo que no es uso está en su guía.
  assert.deepEqual(commands.filter((name) => helpFor(name).length > 3000), []);
  assert.match(helpFor("work:add"), /nilo guide planning/);
  for (const args of [["next", "--help"], ["help", "next"], ["next", "help"]]) assert.equal(run(...args).stdout, helpFor("next").trimEnd(), args.join(" "));
  assert.match(run("help", "code:run").stdout, /code:run:show/);
  assert.match(run("help", "relay:stop").stderr, /relay:stop se retiró en 15\.0\.0/);
});

test("un error de una o dos letras sugiere el comando o la flag, y conserva su código de salida", () => {
  const typo = run("stauts", "--json-errors");
  assert.equal(typo.status, 2);
  assert.equal(JSON.parse(typo.stderr).error.fix, "nilo status");
  for (const [written, meant] of [["nxt", "next"], ["acount:use", "account:use"], ["profle:show", "profile:show"], ["upgrdae", "upgrade"]]) assert.match(unknownCommand(written).message, new RegExp(`quizá es \`nilo ${meant}\``), written);
  // El que más se inventan los agentes: no hay uno parecido, pero sí una familia.
  assert.match(unknownCommand("code:run:status").message, /los de code:run son code:run:start, code:run:show/);
  assert.match(unknownCommand("inventado").message, /^Comando desconocido: inventado; .*`nilo help`/);
  assert.match(unknownArgument("next", "--projct").message, /quizá es --project/);
  assert.match(unknownArgument("next", "algo").message, /`nilo help next`/);
  assert.equal(run("next", "--projct", "x").status, 2);
  assert.match(checkCliCommand("nilo stauts").errors.join(), /quizá es/);
});
