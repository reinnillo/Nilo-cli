import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { archiveSettledRuns, listExternalRuns, writeExternalRun } from "#agents/external-runs";
import { withReadScope } from "#core/read-scope";

test("NX2: consultar otra unit no vuelve a parsear los runs ajenos y cada lector tiene su copia", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-indice-runs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (let index = 0; index < 60; index += 1) {
    await writeExternalRun(root, { run_id: `ext-i${index}-abcdef`, work_item_id: `unit-${index}`, status: "COMPLETED",
      started_at: new Date(index * 1000).toISOString(), provider: "codex", initiative_id: "proyecto", nested: { value: index } });
  }
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (text, ...rest) => { if (String(text).includes('"run_id"')) parsed += 1; return parse(text, ...rest); };
  try {
    await withReadScope(async () => {
      const [first] = await listExternalRuns(root, { unit: "unit-1" });
      first.nested.value = -1;
      const [second] = await listExternalRuns(root, { unit: "unit-2", provider: "codex", initiative: "proyecto" });
      assert.equal(second.nested.value, 2);
      assert.deepEqual(await listExternalRuns(root, { unit: "ausente" }), []);
      assert.ok(parsed <= 62, `se parsearon ${parsed} registros: el catálogo y sólo los resultados de cada consulta`);
      assert.equal((await listExternalRuns(root, { unit: "unit-1" }))[0].nested.value, 1, "las copias no se contaminan");
      await writeExternalRun(root, { ...second, status: "FAILED" });
      assert.equal((await listExternalRuns(root, { unit: "unit-2" }))[0].status, "FAILED", "escribir invalida el índice del ámbito");
      await writeExternalRun(root, { ...second, run_id: "ext-nuevo-abcdef", work_item_id: "nueva" });
      assert.equal((await listExternalRuns(root, { unit: "nueva" }))[0].run_id, "ext-nuevo-abcdef", "crear invalida también el listado");
      await archiveSettledRuns(root, { liveUnits: new Set(), liveInitiatives: new Set() });
      assert.deepEqual(await listExternalRuns(root, {}, { includeArchived: false }), [], "archivar invalida las dos vistas");
      assert.equal((await listExternalRuns(root)).length, 61, "el listado completo conserva los archivados");
    });
    assert.equal((await listExternalRuns(root, { unit: "unit-2" }))[0].status, "FAILED", "el ámbito siguiente lee el estado actual");
  } finally { JSON.parse = parse; }
});
