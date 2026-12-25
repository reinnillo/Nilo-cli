import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** TX1 (1.8.0): Nilo es el programa, uno por equipo; un proyecto trabaja con él, no «tiene un Nilo». */

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
/** Lo que hacía creer que hay un Nilo por carpeta. */
const ONE_PER_PROJECT = /\b(?:[Uu]n|[Oo]tro|[Nn]ingún|su propio|cada) Nilo\b(?! (?:por|en cada) (?:equipo|máquina))|carpeta (?:no )?tiene Nilo|sin Nilo\.|(?:[Pp]oner|[Pp]ongo|[Ii]nstala) Nilo en (?:\$\{|el proyecto|un proyecto|tu proyecto|esta carpeta)|se instala en tu proyecto|installs into your project|Nilo \$\{[^}]+\} ya está en/g;
const withoutComments = (code) => code.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1").replace(/(^|\s)\/\/[^\n]*/g, "$1");

async function under(folder, pattern) {
  const entries = await readdir(join(PACKAGE, folder), { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && pattern.test(entry.name)).map((entry) => join(entry.parentPath, entry.name));
}

test("ningún texto dice que cada proyecto tiene un Nilo", async () => {
  for (const old of ["Esta carpeta no tiene Nilo.", "con su propio Nilo", "Poner Nilo en ${plan.root}", "Nilo se instala en tu proyecto", "Nilo ${VERSION} ya está en ${root}"]) assert.match(old, new RegExp(ONE_PER_PROJECT.source), old);
  const files = [...await under("src", /\.mjs$/), ...await under("desktop", /\.(?:c|m)?js$/), ...await under("templates/nilo/guides", /\.md$/), join(PACKAGE, "README.md"), join(PACKAGE, "README.es.md")];
  const found = [];
  for (const path of files) {
    const text = await readFile(path, "utf8");
    for (const match of (path.endsWith(".md") ? text : withoutComments(text)).matchAll(ONE_PER_PROJECT)) found.push(`${path.slice(PACKAGE.length)}: ${match[0]}`);
  }
  assert.deepEqual(found, []);
});

test("las dos portadas dicen que el programa se instala una vez y qué queda en cada proyecto", async () => {
  const [english, spanish] = await Promise.all(["README.md", "README.es.md"].map((name) => readFile(join(PACKAGE, name), "utf8")));
  assert.match(english, /installed once on your computer/); assert.match(english, /each\s+project only gets a folder, `\.Nilo`/);
  assert.match(spanish, /se instala una vez en tu equipo/); assert.match(spanish, /en cada proyecto\s+sólo guarda una carpeta, `\.Nilo`/);
});
