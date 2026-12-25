import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unitDirectory, unitFile, unitKey, unitRefFromKey } from "#work/unit-ref";

test("la clave de un id legado es el id tal cual: ningún fichero existente cambia de nombre", () => {
  for (const id of ["UNIT-001", "FIX.RUTAS_2", "A--B", "U-000"]) {
    assert.equal(unitKey(id), id);
    assert.equal(unitRefFromKey(unitKey(id)), id);
  }
});

test("una referencia por initiative tiene una clave sin separador de ruta y vuelve a la misma referencia", () => {
  for (const ref of ["creacion-componente-btnSubmint/U-000", "abc/U-012", "modulo-pagos/U-1000"]) {
    const key = unitKey(ref);
    assert.doesNotMatch(key, /[\\/]/);
    assert.equal(unitRefFromKey(key), ref);
  }
  assert.equal(unitKey("abc/U-000"), "abc--U-000");
  // Dos initiatives con su U-000 no comparten clave.
  assert.notEqual(unitKey("uno-a/U-000"), unitKey("dos-b/U-000"));
});

test("fichero y directorio de la unit salen de la misma clave", () => {
  assert.equal(unitFile("base", "abc/U-000"), join("base", "abc--U-000.json"));
  assert.equal(unitFile("base", "abc/U-000", ".jsonl"), join("base", "abc--U-000.jsonl"));
  assert.equal(unitFile("base", "UNIT-001", "-17.json"), join("base", "UNIT-001-17.json"));
  assert.equal(unitDirectory("base", "abc/U-000"), join("base", "abc--U-000"));
});

// Todo directorio del runtime que guarda por unit: si una ruta hacia uno de
// ellos lleva el id pelado, esa unit no tiene la clave de este módulo.
const PER_UNIT = /\b(claims|codeRuns|code-runs|findings|workHistoryEvents|history|telemetry|securityAuthorizations|recovery|"audits"|"runs"|"plans"|"proposals")\b/;
const RAW_ID = /\$\{(id|unitId|item\.id|[\w.]*work_item_id|[\w.]*unit_id)\}|, (id|unitId|[\w.]*work_item_id|[\w.]*unit_id)\)/;

test("ninguna ruta por unit del runtime se construye fuera de unit-ref", async () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const files = (await readdir(src, { recursive: true })).filter((name) => name.endsWith(".mjs") && !name.endsWith("unit-ref.mjs"));
  const raw = [];
  for (const name of files) {
    const lines = (await readFile(join(src, name), "utf8")).split("\n");
    lines.forEach((text, index) => {
      const line = text.replace(/unit(File|Directory)\((?:[^()]|\([^()]*\))*\)/g, "");
      if ((line.includes("join(") || line.includes(".Nilo/runtime/") || line.includes("RUNTIME}/")) && PER_UNIT.test(line) && RAW_ID.test(line)) raw.push(`${name}:${index + 1}`);
    });
  }
  assert.deepEqual(raw, []);
});
