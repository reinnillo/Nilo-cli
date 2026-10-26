import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const promptPath = join(root, "templates", "prompts", "planner.md");

test("el prompt del planner es un contrato operativo conciso, sin historia de migraciones", async () => {
  const prompt = await readFile(promptPath, "utf8");
  assert.ok(prompt.split(/\s+/).filter(Boolean).length <= 600, "el prompt del planner volvió a crecer");
  for (const historia of ["UNASSIGNED", "antes de 5.0.0", "nacidas antes"]) {
    assert.equal(prompt.includes(historia), false, `historia en el prompt: ${historia}`);
  }
});

test("el prompt del planner declara el árbol, los insumos de inspección y los criterios de unit y block", async () => {
  const prompt = await readFile(promptPath, "utf8");
  assert.match(prompt, /Initiative → Phase → Block → Unit/);
  assert.match(prompt, /## Fuentes de verdad/);
  for (const fuente of ["initiative.json", "units/<unit>.json", "code:unit:validate", "index.json", "snapshot.json"]) {
    assert.ok(prompt.includes(fuente), `falta la fuente de verdad ${fuente}`);
  }
  // Insumos mínimos de inspección, en orden.
  const insumos = ["la initiative y su árbol", "las units existentes con sus dependencias", "la arquitectura", "los conflictos y hallazgos abiertos"];
  const posiciones = insumos.map((insumo) => prompt.indexOf(insumo));
  posiciones.forEach((posicion, index) => assert.notEqual(posicion, -1, `falta el insumo: ${insumos[index]}`));
  assert.deepEqual([...posiciones].sort((a, b) => a - b), posiciones);
  // Criterios mecánicos, no adjetivos.
  assert.match(prompt, /write-set explícito, `max_files_changed` acotado, una sola entrega verificable y sus dependencias nombradas/);
  assert.match(prompt, /misma etapa, resultado esperado y dependencia de coordinación|comparten etapa, resultado esperado y dependencia de coordinación/);
});

test("cada dato del prompt del planner tiene una única fuente y sólo cita comandos que existen", async () => {
  const prompt = await readFile(promptPath, "utf8");
  // El comando de creación aparece una sola vez: no se repite con variantes.
  assert.equal(prompt.match(/nilo work:add /g).length, 1);
  // La lista de campos del code_unit vive en un solo lugar.
  assert.equal(prompt.match(/implementation_guidance \{/g).length, 1);

  const help = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--help"], { cwd: root, encoding: "utf8" }).stdout;
  const known = new Set([...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]));
  for (const [, command] of prompt.matchAll(/`?nilo ([a-z0-9:_-]+)/g)) assert.ok(known.has(command), `el prompt cita nilo ${command}, que la CLI no tiene`);
});

// 7.0.0: el prompt enseña el contrato del árbol que el código hace cumplir. Las
// expectativas salen del catálogo, no de una copia. Desde 9.0.0 no hay topes y
// desde 15.0.0 (F2) un bloque puede tener una sola unit.
test("el prompt del planner enseña los tipos de fase, el bloque de una unit y que Nilo numera: sin ids elegidos por el agente", async () => {
  const { PHASE_KINDS } = await import("#work/phase-kinds");
  const prompt = await readFile(promptPath, "utf8");
  for (const [kind, { roles }] of Object.entries(PHASE_KINDS)) {
    assert.ok(prompt.includes(`\`${kind}\` (${roles.join(", ")}`), `el prompt no enseña la fase ${kind} con sus roles ${roles.join(", ")}`);
  }
  assert.match(prompt, /block es coherente.*Puede tener una sola unit/);
  assert.doesNotMatch(prompt, /Tope|units por bloque/, "sin topes por nivel");
  assert.match(prompt, /Initiative → Phase → Block → Unit/);
  assert.match(prompt, /PHASE-KIND-MISMATCH/);
  for (const declared of ["kind, deliverable, exit_criteria", "goal", "scope[]"]) assert.ok(prompt.includes(declared), `falta lo que declara un nodo nuevo: ${declared}`);
  // Nada que el agente nombre: ni --id al crear, ni ids de nodo, ni relleno.
  for (const legacy of ["work:add --id", "phase_title", "session_title", "block_title", "ids de relleno", "-PHASE", "elige ids", "Session", "sesión `{", "S-0"]) {
    assert.equal(prompt.includes(legacy), false, `el prompt enseña un id elegido por el agente: ${legacy}`);
  }
  assert.match(prompt, /tú no eliges números/);
});
