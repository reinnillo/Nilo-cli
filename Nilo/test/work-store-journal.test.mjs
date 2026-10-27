import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { generateWorkIndex, rebuildWorkIndex, reconcileWorkTree, verifyWorkTree } from "#work/work-plan";
import { nextAction } from "#work/next";
import { readJournalEntries, storeDrift } from "#work/store-journal";
import { validateProject } from "#validation/validate";
import { removeAuthorizedUnit, updateAuthorizedUnit } from "./support/planning.mjs";
import { UNIT, proyecto } from "./support/code-cycle.mjs";

/**
 * Diario del almacén (I1, 10.0.0). En #85 un planner editó el JSON de una unit
 * y corrió `work:index:rebuild --apply`: el índice reestampó el sha256 y
 * `work:verify` y `validate` pasaron. Ahora cada escritura de un comando queda
 * en el diario, y lo que no coincide con él se ve en `work:verify`, `validate`
 * y `next`, venga de Edit, de Bash o de un script; ni el índice ni otro comando
 * lo reestampan.
 */

const REASON = "El plan cambió tras las respuestas del Human-Gate";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-store-journal-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return proyecto(parent, "diario");
}

const journal = async (root, initiative) => (await readFile(join(harnessPaths(root).work, "journal", `${initiative}.jsonl`), "utf8"))
  .trim().split("\n").map((line) => JSON.parse(line));
const storePath = (root, path) => relative(harnessPaths(root).work, path).replaceAll("\\", "/");

/** Los bytes de todo el almacén y su diario: lo que un rechazo no puede tocar. */
async function storeBytes(root) {
  const work = harnessPaths(root).work; const bytes = {};
  for (const area of ["queue", "history", "journal"]) {
    const entries = await readdir(join(work, area), { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of entries.filter((file) => file.isFile())) {
      const path = join(entry.parentPath, entry.name);
      bytes[storePath(root, path)] = await readFile(path, "utf8");
    }
  }
  return bytes;
}

test("tras cada comando de escritura el diario coincide con el almacén, con el comando y el agente", async (t) => {
  const root = await fixture(t);
  assert.deepEqual(await storeDrift(root), []);
  const { path, initiative_id: initiative } = await getWorkItem(root, UNIT);
  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { goal: "Un objetivo nuevo que el plan replanificado pide" }, reason: REASON });
  assert.deepEqual(await storeDrift(root), []);
  const written = (await journal(root, initiative)).filter((entry) => entry.path === storePath(root, path)).at(-1);
  assert.equal(written.event, "work-update");
  assert.equal(written.actor, "test-planner");
  await removeAuthorizedUnit({ project: root, id: UNIT, reason: REASON });
  assert.deepEqual(await storeDrift(root), []);
  const removed = (await journal(root, initiative)).filter((entry) => entry.event === "work-remove");
  assert.ok(removed.some((entry) => entry.path === storePath(root, path) && entry.sha256 === null), "la unit sale de queue/ en el diario");
  assert.ok(removed.some((entry) => entry.path.startsWith(`history/${initiative}/units/`) && entry.sha256), "y entra en el histórico");
  assert.ok(removed.every((entry) => entry.actor === "test-planner"));
  await verifyWorkTree({ project: root });
});

/**
 * Cada forma de cambiar el almacén por fuera: qué se toca, cómo se deshace
 * (restaurar los bytes, como haría git) y un comando que escribiría encima.
 */
const EDITS = {
  "un campo de una unit": {
    async edit(root) {
      const { path } = await getWorkItem(root, UNIT);
      const original = await readFile(path, "utf8");
      await writeFile(path, `${JSON.stringify({ ...JSON.parse(original), goal: "Editado a mano por fuera de work:update" }, null, 2)}\n`);
      return { path, undo: () => writeFile(path, original) };
    },
    command: (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { risk: "high" }, reason: REASON }),
  },
  "el árbol": {
    async edit(root) {
      const { initiative_id: initiative } = await getWorkItem(root, UNIT);
      const path = join(harnessPaths(root).queue, initiative, "initiative.json");
      const original = await readFile(path, "utf8");
      await writeFile(path, `${JSON.stringify({ ...JSON.parse(original), title: "Retitulada a mano" }, null, 2)}\n`);
      return { path, undo: () => writeFile(path, original) };
    },
    command: (root) => removeAuthorizedUnit({ project: root, id: UNIT, reason: REASON }),
  },
  "un fichero nuevo": {
    async edit(root) {
      const { path: existing, item } = await getWorkItem(root, UNIT);
      const path = join(existing, "..", "creada-a-mano.json");
      await writeFile(path, `${JSON.stringify({ ...item, id: "UNIT-A-MANO", code_unit: { ...item.code_unit, id: "UNIT-A-MANO" } }, null, 2)}\n`);
      return { path, undo: () => rm(path) };
    },
    command: (root) => removeAuthorizedUnit({ project: root, id: UNIT, reason: REASON }),
  },
};

for (const [form, { edit, command }] of Object.entries(EDITS)) {
  test(`${form} cambiado por fuera: work:verify, validate y next dan WORK-STORE-OUT-OF-BAND y nada lo reestampa`, async (t) => {
    const root = await fixture(t);
    const { path, undo } = await edit(root);
    const shown = `.Nilo/work/${storePath(root, path)}`;
    const named = (error) => error.message.startsWith("WORK-STORE-OUT-OF-BAND") && error.message.includes(shown);
    // La vía de #85: regenerar el índice desde lo que hay en disco ya no lo blanquea.
    const index = await readFile(harnessPaths(root).workIndex, "utf8");
    await assert.rejects(rebuildWorkIndex(root), named);
    assert.equal(await readFile(harnessPaths(root).workIndex, "utf8"), index, "work:index:rebuild no reescribe el índice");
    // Y aunque el índice se regenere igual, el diario sigue diciendo que no lo escribió un comando.
    if (form === "un campo de una unit") await generateWorkIndex(root);
    await assert.rejects(verifyWorkTree({ project: root }), named);
    const reconcile = await reconcileWorkTree({ project: root, apply: true });
    assert.equal(reconcile.applied, false, "reconciliar no adopta la edición");
    assert.ok(reconcile.diagnostics.some((entry) => entry.startsWith("WORK-STORE-OUT-OF-BAND") && entry.includes(shown)));
    const report = await validateProject(root);
    assert.ok(report.errors.some((entry) => entry.includes("WORK-STORE-OUT-OF-BAND") && entry.includes(shown)), report.errors.join("\n"));
    const next = await nextAction({ project: root });
    assert.equal(next.next.command, "nilo work:verify");
    assert.ok(next.next.why.includes(shown), next.next.why);
    assert.deepEqual(next.work_store.out_of_band.map((entry) => entry.path), [storePath(root, path)]);
    // Un comando tampoco escribe encima de lo que no escribió él, ni a medias.
    const before = await storeBytes(root);
    await assert.rejects(command(root), named);
    assert.deepEqual(await storeBytes(root), before);
    // Deshecho, el almacén vuelve a ser lo que dice el diario.
    await undo();
    assert.deepEqual(await storeDrift(root), []);
    await generateWorkIndex(root);
    await verifyWorkTree({ project: root });
  });
}

test("un fichero del almacén que falta, y una línea del diario ilegible, también son WORK-STORE-OUT-OF-BAND", async (t) => {
  const root = await fixture(t);
  const { path, initiative_id: initiative } = await getWorkItem(root, UNIT);
  const original = await readFile(path, "utf8");
  await rm(path);
  assert.deepEqual((await storeDrift(root)).map(({ path: changed, problem }) => [changed, problem]), [[storePath(root, path), "missing"]]);
  await writeFile(path, original);
  assert.deepEqual(await storeDrift(root), []);
  const journalPath = join(harnessPaths(root).work, "journal", `${initiative}.jsonl`);
  await writeFile(journalPath, `${await readFile(journalPath, "utf8")}{no es json\n`);
  assert.deepEqual((await storeDrift(root)).map(({ path: changed, problem }) => [changed, problem]), [[`journal/${initiative}.jsonl`, "unreadable"]]);
  await assert.rejects(verifyWorkTree({ project: root }), /WORK-STORE-OUT-OF-BAND: .*línea \d+ ilegible/);
});

test("readJournalEntries da las escrituras de todos los diarios de la más reciente a la más antigua, sin las líneas ilegibles", async (t) => {
  const root = await fixture(t);
  const { initiative_id: initiative } = await getWorkItem(root, UNIT);
  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { goal: "Un objetivo nuevo que el plan replanificado pide" }, reason: REASON });
  const all = await readJournalEntries(root);
  assert.equal(all.length, (await journal(root, initiative)).length);
  assert.equal(all[0].event, "work-update");
  assert.deepEqual(all.map((entry) => entry.at), all.map((entry) => entry.at).sort().reverse());
  assert.deepEqual((await readJournalEntries(root, { limit: 1 })).map((entry) => entry.event), ["work-update"]);
  assert.ok((await readJournalEntries(root, { since: all[0].at })).every((entry) => entry.at >= all[0].at));
  await writeFile(join(harnessPaths(root).work, "journal", "rota.jsonl"), "no es json\n", "utf8");
  assert.equal((await readJournalEntries(root)).length, all.length);
});
