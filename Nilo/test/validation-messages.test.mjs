import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { LOWER_ID, UPPER_ID, assertString } from "#core/json";
import { addAuthorizedWorkItem, addWorkItemAsPlanner } from "./support/planning.mjs";

/**
 * "debe ser texto no vacío" para un goal de 11 caracteres, o "formato
 * inválido: U1" sin decir cuál se esperaba: el error obligaba a leer el código.
 */
test("un texto vacío, corto o con otro formato dice qué mínimo o qué formato espera", () => {
  assert.throws(() => assertString("  ", "work-item.goal", { min: 12 }), /^Error: work-item\.goal debe ser texto no vacío \(mínimo 12 caracteres\)$/);
  assert.throws(() => assertString(undefined, "owner"), /^Error: owner debe ser texto no vacío$/);
  assert.throws(() => assertString("Audit sum", "objective", { min: 12 }), /^Error: objective necesita al menos 12 caracteres \(tiene 9\)$/);
  assert.throws(() => assertString("U1", "work-item.id", { pattern: UPPER_ID }),
    /^Error: work-item\.id tiene formato inválido: U1 \(esperado: MAYÚSCULAS, 3-80 caracteres de A-Z, 0-9, punto, guion o guion bajo\)$/);
  assert.throws(() => assertString("Skill", "id", { pattern: LOWER_ID }), /\(esperado: minúsculas, 3-80 caracteres/);
  // Un patrón sin descripción registrada sigue diciendo cuál es.
  assert.throws(() => assertString("x", "campo", { pattern: /^y+$/ }), /\(esperado: el patrón \^y\+\$\)$/);
  assert.equal(assertString("UNIT-001", "id", { pattern: UPPER_ID }), "UNIT-001");
});

test("work:add responde con el mínimo del goal y rechaza un id elegido por el planner", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-mensajes-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "mensajes");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Mensajes" }));
  const root = await resolveProject(created);
  const base = { project: root, risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] };
  await assert.rejects(addAuthorizedWorkItem({ ...base, id: "UNIT-CORTA", goal: "Once letras" }),
    /work-item\.goal necesita al menos 12 caracteres \(tiene 11\)/);
  await assert.rejects(addWorkItemAsPlanner({ ...base, id: "U1", goal: "Un objetivo con longitud suficiente", initiativeId: "mensajes",
    phaseTitle: "Fase", sessionTitle: "Sesión", blockTitle: "Bloque" }), /WORK-ADD-ID-ASSIGNED: Nilo asigna la referencia de la unit \(mensajes\/U-000\); quita --id/);
});

// Cada patrón que se pasa a assertString tiene que llegar con su descripción:
// uno nuevo sin ella volvería a responder sólo "formato inválido".
test("todo patrón que valida un identificador declara su formato legible", async () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const files = (await readdir(src, { recursive: true })).filter((name) => name.endsWith(".mjs"));
  const sinDescripcion = [];
  // Los de #core/json se declaran allí con su descripción y se importan.
  const core = await readFile(join(src, "core", "json.mjs"), "utf8");
  const described = new Set([...core.matchAll(/export const ([A-Z_]+) = describedPattern\(/g)].map(([, name]) => name));
  for (const name of files) {
    const text = await readFile(join(src, name), "utf8");
    const imported = new Set([...text.matchAll(/import \{([^}]*)\} from "#core\/json"/g)]
      .flatMap(([, names]) => names.split(",").map((entry) => entry.trim())));
    for (const [, constant] of text.matchAll(/\{ pattern: ([A-Z_]+) \}/g)) {
      const declared = new RegExp(`const ${constant} = (UPPER_ID|LOWER_ID|describedPattern\\()`).test(text)
        || (imported.has(constant) && described.has(constant));
      if (!declared) sinDescripcion.push(`${name}: ${constant}`);
    }
    for (const [inline] of text.matchAll(/\{ pattern: \/[^}]*\}/g)) sinDescripcion.push(`${name}: ${inline}`);
  }
  assert.deepEqual([...new Set(sinDescripcion)], []);
});

// Los patrones de id de units, initiatives y nodos del árbol tienen un solo
// dueño. Una copia en línea diverge en cuanto el formato cambia: la que
// quedaba en un módulo seguía aceptando sólo MAYÚSCULAS cuando el resto ya no.
test("ningún módulo define en línea un patrón de id de unit, initiative o nodo", async () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const files = (await readdir(src, { recursive: true })).filter((name) => name.endsWith(".mjs") && !name.endsWith("json.mjs"));
  const family = /\[A-Z0-9\]\[A-Z0-9\._-\]|\[PSBU\]-\d|U-\d\{3|\[a-z\]\[a-zA-Z0-9\]/;
  const inline = [];
  for (const name of files) {
    const lines = (await readFile(join(src, name), "utf8")).split("\n");
    lines.forEach((line, index) => { if (family.test(line)) inline.push(`${name}:${index + 1}`); });
  }
  assert.deepEqual(inline, []);
});

test("los patrones de id de 7.0.0 viven en #core/json y dicen su formato", async () => {
  const json = await import("#core/json");
  for (const name of ["UPPER_ID", "INITIATIVE_SLUG", "INITIATIVE_ID", "NODE_SEQ_ID", "UNIT_REF"]) {
    assert.ok(json[name] instanceof RegExp, `${name} exportado`);
    assert.throws(() => assertString("?", name, { pattern: json[name] }), /\(esperado: (?!el patrón)/, `${name} describe su formato`);
  }
});
