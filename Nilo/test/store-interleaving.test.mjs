// AL2 (1.8.0): un fichero del almacén y su línea del diario sólo valen juntos, y quien leía entre los dos acusaba a Nilo de
// un cambio a mano (#106). Aquí la escritura se detiene en cada punto y un lector mira: nunca ve una diferencia falsa.
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { SCM_STORE } from "#core/snapshot";
import { assertStoreIntegrity, storeDrift as driftOf, storeWrite as writeIn } from "#core/store-journal";
import { WORK_STORE } from "#work/store-journal";

const STORES = {
  "de trabajo": { store: WORK_STORE, one: "queue/pagos/units/cobro.json", two: "history/pagos/units/cobro.json", key: "pagos" },
  "de instantáneas": { store: SCM_STORE, one: `snapshots/${"a".repeat(64)}.json`, two: `snapshots/${"b".repeat(64)}.json`, key: "scm" },
};

async function fixture(t, { store, one }) {
  const root = await mkdtemp(join(tmpdir(), "nilo-intercalado-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (path) => join(root, ".Nilo", store.directory, path);
  const put = async (path, text) => { await mkdir(dirname(at(path)), { recursive: true }); await writeFile(at(path), text); return { [path]: sha256(text) }; };
  await writeIn(root, [one], { event: "alta" }, () => put(one, "uno"), store);
  return { root, at, put, drift: () => driftOf(root, { store }) };
}

/** Las tres escrituras del almacén, y lo que cada una deja en disco. */
const WRITES = {
  escribir: { paths: ({ one }) => [one], perform: ({ put }, { one }) => put(one, "dos") },
  mover: { paths: ({ one, two }) => [one, two], perform: async ({ at }, { one, two }) => {
    await mkdir(dirname(at(two)), { recursive: true }); await rename(at(one), at(two)); return { [one]: null, [two]: sha256("uno") };
  } },
  quitar: { paths: ({ one }) => [one], perform: async ({ at }, { one }) => { await rm(at(one)); return { [one]: null }; } },
};

for (const [label, target] of Object.entries(STORES)) {
  for (const [name, write] of Object.entries(WRITES)) {
    test(`almacén ${label}, ${name}: un lector no ve una diferencia ni antes ni después de cambiar el fichero`, async (t) => {
      const box = await fixture(t, target);
      const readers = [];
      const look = async () => { readers.push(box.drift()); await new Promise((resolve) => { setTimeout(resolve, 60); }); };
      await writeIn(box.root, write.paths(target), { event: name }, async () => {
        await look();
        const digests = await write.perform(box, target);
        await look();
        return digests;
      }, target.store);
      readers.push(box.drift());
      for (const seen of await Promise.all(readers)) assert.deepEqual(seen, []);
    });
  }

  test(`almacén ${label}: una línea a medio escribir se espera, no se acusa`, async (t) => {
    const box = await fixture(t, target);
    const journal = join(box.root, ".Nilo", target.store.directory, "journal", `${target.key}.jsonl`);
    const last = (await readFile(journal, "utf8")).trim();
    let seen;
    await withLock(harnessPaths(box.root).locks, `store-${target.store.directory}`, async () => {
      await appendFile(journal, last.slice(0, 20));
      seen = box.drift();
      await new Promise((resolve) => { setTimeout(resolve, 60); });
      await appendFile(journal, `${last.slice(20)}\n`);
    });
    assert.deepEqual(await seen, []);
  });

  test(`almacén ${label}: lo cambiado por fuera se detecta siempre, también con escrituras en curso`, async (t) => {
    const box = await fixture(t, target);
    const edits = [
      ["changed", () => writeFile(box.at(target.one), "a mano")],
      ["missing", () => rm(box.at(target.one))],
      ["unrecorded", async () => { await mkdir(dirname(box.at(target.two)), { recursive: true }); await writeFile(box.at(target.two), "nuevo"); }],
    ];
    for (const [problem, edit] of edits) {
      await edit();
      let seen;
      const other = target.key === "scm" ? `snapshots/${"c".repeat(64)}.json` : "queue/pagos/units/otra.json";
      await writeIn(box.root, [other], { event: "otra" }, async () => { const done = await box.put(other, problem); seen = box.drift(); return done; }, target.store);
      assert.deepEqual((await seen).map((entry) => entry.problem), [problem]);
      await box.put(target.one, "uno");
      await rm(box.at(target.two), { force: true });
    }
  });
}

test("si otro no suelta el almacén, no se acusa: se dice que no se pudo comprobar", async (t) => {
  const target = STORES["de trabajo"];
  const box = await fixture(t, target);
  await writeFile(box.at(target.one), "a mano");
  await withLock(harnessPaths(box.root).locks, "store-work", async () => {
    const seen = await box.drift();
    await assert.rejects(assertStoreIntegrity(box.root, { store: target.store }), (error) => error.code === "LOCK-BUSY" && !/OUT-OF-BAND/.test(error.message));
    assert.deepEqual(seen.map(({ path, problem }) => ({ path, problem })), [{ path: target.one, problem: "unverified" }]);
  });
  assert.equal((await box.drift())[0].problem, "changed");
});

test("ocho escritores y un lector a la vez: ninguna diferencia falsa y ninguna escritura perdida", async (t) => {
  const target = STORES["de trabajo"];
  const box = await fixture(t, target);
  let writing = true;
  const reader = (async () => { const wrong = []; while (writing) wrong.push(...await box.drift()); return wrong; })();
  await Promise.all(Array.from({ length: 8 }, async (_, writer) => {
    const path = `queue/pagos/units/u-${writer}.json`;
    for (let turn = 0; turn < 6; turn += 1) await writeIn(box.root, [path], { event: "turno" }, () => box.put(path, `${turn}`), target.store);
  }));
  writing = false;
  assert.deepEqual(await reader, []);
  assert.deepEqual(await box.drift(), []);
});
