import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { usageEntries } from "#cli/usage";

/**
 * Lo que carga cada orden (TR1, 1.7.3). La CLI importaba todos sus módulos antes
 * de leer los argumentos, y `--version` tardaba lo que la orden más larga. Cada
 * comando importa ahora los suyos al ejecutarse: un nombre mal escrito ahí sólo
 * lo vería quien lo ejecute, así que aquí se comprueban todos.
 */

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const code = (text) => text.replace(/^\s*(?:\/\/|\*|\/\*\*).*$/gm, "");

/** Las funciones de la CLI y, de runCli, cada bloque de comando: las piezas que importan por su cuenta. */
function pieces(source) {
  const [head, body] = source.split("export async function runCli(args) {");
  const functions = [...head.matchAll(/^(?:async )?function (\w+)[\s\S]*?^\}/gm)].map((match) => ({ name: match[1], text: match[0] }));
  const starts = [...body.matchAll(/^ {2}if \(command === "([^"]+)"/gm)];
  return [...functions, { name: "runCli", text: body.slice(0, starts.find((match) => match[1] === "init").index) },
    ...starts.map((match, index) => ({ name: match[1], text: body.slice(match.index, starts[index + 1]?.index) }))];
}

const imported = (text) => [...text.matchAll(/const \{ ([^}]+) \} = await import\("([^"]+)"\)/g)]
  .flatMap((match) => match[1].split(",").map((name) => ({ name: name.trim(), module: match[2] })));

test("la versión, la ayuda y un error de uso no cargan ningún módulo de trabajo", async () => {
  const seen = new Set();
  const visit = async (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, target] of (await read(path)).matchAll(/^(?:import|export)\b[^;]*?from "#([^"]+)"/gm)) await visit(`src/${target}.mjs`);
  };
  await visit("bin/nilo.mjs");
  assert.ok(seen.has("src/cli/cli.mjs") && seen.has("src/cli/usage.mjs"));
  assert.deepEqual([...seen].filter((path) => !/^(?:bin|src\/cli|src\/core)\//.test(path)), [], "se cargan con cualquier orden");
});

test("cada comando importa módulos que existen y nombres que exportan", async () => {
  const modules = new Map();
  const missing = [];
  for (const { name: piece, text } of pieces(await read("src/cli/cli.mjs"))) {
    for (const { name, module } of imported(text)) {
      if (!modules.has(module)) modules.set(module, await import(module));
      if (!(name in modules.get(module))) missing.push(`${piece}: ${module} no exporta ${name}`);
    }
  }
  assert.ok(modules.size > 60, `sólo se han visto ${modules.size} módulos`);
  assert.deepEqual(missing, []);
});

test("ninguna pieza de la CLI usa un nombre que importa otra", async () => {
  const all = pieces(code(await read("src/cli/cli.mjs")));
  const names = new Set(all.flatMap(({ text }) => imported(text).map(({ name }) => name)));
  const loose = [];
  for (const { name: piece, text } of all) {
    const own = new Set(imported(text).map(({ name }) => name));
    for (const name of names) if (!own.has(name) && new RegExp(`(?<![\\w.$"'\`:-])${name}(?![\\w$"'\`-])`).test(text)) loose.push(`${piece} usa ${name} sin importarlo`);
  }
  assert.deepEqual(loose, []);
});

test("cada comando de la ayuda tiene su bloque", async () => {
  const source = await read("src/cli/cli.mjs");
  const handled = new Set([...source.matchAll(/command === "([^"]+)"/g)].map((match) => match[1]));
  assert.deepEqual([...new Set(usageEntries().map(({ name }) => name))].filter((name) => !handled.has(name)), []);
});
