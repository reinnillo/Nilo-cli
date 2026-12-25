import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { scmFor } from "#core/scm";
import { commitSnapshot, createBaseSnapshot, headId, resolveSnapshot, snapshotPaths } from "#core/snapshot";
import { mountBlockTree } from "#execution/block-tree";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { useScmProvider } from "#install/scm-provider";

/**
 * #95 (21.1.0, I2): lo que la CLI escribe en `.Nilo/scm` y cambió por fuera —por
 * Edit, por Bash o por otro proceso— se detecta al leerlo. `HEAD` y las
 * instantáneas llevan su diario y se comparan antes de congelar, montar o medir
 * un candidato; un objeto se verifica contra su nombre y una instantánea contra
 * su id. Un falsificador que reescribe también el diario no se detecta: Nilo no
 * resiste a quien tiene su mismo usuario, y lo dice la documentación.
 */

const OUT_OF_BAND = /SCM-STORE-OUT-OF-BAND/;

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

/** Una raíz `none` con base y un congelado, como la deja el flujo. */
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-journal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "app.js", "app\n");
  await write(root, "lib.js", "lib\n");
  const base = await createBaseSnapshot(root);
  await write(root, "app.js", "app 2\n");
  const head = await commitSnapshot(root, ["app.js"], "feat: app 2");
  return { root, base, head };
}

/** Lo que haría Bash: una instantánea nueva con id y tree recomputados, y HEAD movido a ella. */
async function forgeHead(root, files) {
  const parent = headId(root);
  const body = { schema_version: "1.0.0", parent, message: "falsa", created_at: new Date().toISOString(), files };
  const forged = { id: sha256(body), tree: sha256(files), ...body };
  await writeFile(join(snapshotPaths(root).snapshots, `${forged.id}.json`), `${JSON.stringify(forged, null, 2)}\n`);
  await writeFile(snapshotPaths(root).head, `${forged.id}\n`);
  return forged;
}

/** Cada consumidor que lee el almacén antes de actuar: verificar, montar el árbol del bloque y congelar. */
async function assertRejected(root, label) {
  await assert.rejects(scmFor(root).verify(), OUT_OF_BAND, `${label}: verify`);
  await assert.rejects(mountBlockTree(root, { block: "x/P-000/B-000", units: [] }), OUT_OF_BAND, `${label}: árbol del bloque`);
  await assert.rejects(commitSnapshot(root, ["lib.js"], "x"), OUT_OF_BAND, `${label}: congelar`);
}

test("none: el flujo normal lleva el diario de HEAD y de cada instantánea, y verificar pasa", async (t) => {
  const { root, base, head } = await project(t);
  const journal = (await readFile(join(snapshotPaths(root).directory, "journal", "scm.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(journal.map((entry) => [entry.path, entry.event]), [
    [`snapshots/${base.id}.json`, "scm:base"], ["HEAD", "scm:base"], [`snapshots/${head.id}.json`, "scm:commit"], ["HEAD", "scm:commit"]]);
  await scmFor(root).verify();
  const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, "app.js"), "utf8"), "app 2\n");
});

test("none: una instantánea reescrita con sus hashes recomputados y HEAD movido a ella se rechaza antes de congelar, montar o medir", async (t) => {
  const { root } = await project(t);
  await write(root, "app.js", "lo que nadie congeló\n");
  await forgeHead(root, { "app.js": sha256("lo que nadie congeló\n"), "lib.js": sha256("lib\n") });
  await assertRejected(root, "cabeza falsa");
  await assert.rejects(scmFor(root).verify(), /HEAD no es lo que escribió scm:commit.*snapshots\/[0-9a-f]{64}\.json no lo escribió ningún comando de Nilo/s);
});

test("none: HEAD movido a una instantánea legítima anterior también se rechaza: el diario dice cuál es la cabeza", async (t) => {
  const { root, base } = await project(t);
  await writeFile(snapshotPaths(root).head, `${base.id}\n`);
  await assertRejected(root, "cabeza anterior");
});

test("none: una instantánea editada sin recomputar su id se rechaza al leerla, aunque nadie verifique el diario", async (t) => {
  const { root, head } = await project(t);
  const path = join(snapshotPaths(root).snapshots, `${head.id}.json`);
  const edited = JSON.parse(await readFile(path, "utf8"));
  edited.files["lib.js"] = sha256("otra cosa\n");
  await writeFile(path, `${JSON.stringify(edited, null, 2)}\n`);
  assert.throws(() => resolveSnapshot(root, "HEAD"), /SCM-STORE-OUT-OF-BAND: \.Nilo\/scm\/snapshots\/[0-9a-f]{64}\.json no es la instantánea que nombra/);
  await assert.rejects(scmFor(root).candidate(), OUT_OF_BAND);
  await assertRejected(root, "instantánea editada");
});

test("none: un objeto cambiado no es el contenido que nombra y no se monta", async (t) => {
  const { root } = await project(t);
  const object = join(snapshotPaths(root).objects, sha256("app 2\n"));
  await writeFile(object, "otro contenido\n");
  await write(root, "app.js", "sin congelar\n");
  assert.throws(() => scmFor(root).blobAt("HEAD", "app.js"), /SCM-STORE-OUT-OF-BAND: \.Nilo\/scm\/objects\/[0-9a-f]{64} no es el contenido de app\.js/);
  await assert.rejects(mountBlockTree(root, { block: "x/P-000/B-000", units: [] }), OUT_OF_BAND);
});

test("none: sin el diario, lo que hay no lo escribió ningún comando: borrarlo no esquiva la detección", async (t) => {
  const { root } = await project(t);
  await rm(join(snapshotPaths(root).directory, "journal"), { recursive: true, force: true });
  await assertRejected(root, "diario borrado");
  // Sin diario no hay con qué comparar: el remedio es el de un almacén anterior a él, y no acusa.
  await assert.rejects(scmFor(root).verify(), /\.Nilo\/scm\/HEAD no tiene diario \(el almacén es de antes de él, o el diario se borró\): nilo upgrade --apply adopta/);
});

test("scm:use none y upgrade no disparan la detección; upgrade siembra el diario de un almacén anterior a 21.1.0", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-journal-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, "app.js", "app\n");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Diario scm", scm: "none" }));
  await useScmProvider({ project: root, provider: "none" });
  await scmFor(root).verify();
  // Un proyecto de antes de 21.1.0: el almacén sin diario.
  await rm(join(snapshotPaths(root).directory, "journal"), { recursive: true, force: true });
  await assert.rejects(scmFor(root).verify(), OUT_OF_BAND);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true, JSON.stringify(applied.errors ?? applied));
  assert.ok(existsSync(join(snapshotPaths(root).directory, "journal", "scm.jsonl")));
  await scmFor(root).verify();
  await write(root, "app.js", "app 2\n");
  await commitSnapshot(root, ["app.js"], "feat: después del upgrade");
  await scmFor(root).verify();
  assert.equal((await applyUpgrade({ project: root })).idempotent, true, "la segunda vez no hay nada que sembrar");
  assert.equal(readdirSync(snapshotPaths(root).snapshots).length >= 2, true);
});
