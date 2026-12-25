import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { scmFor } from "#core/scm";
import { CREDENTIAL_NAMES, SENSITIVE_NAMES } from "#core/untrusted-text";
import { SCM_STORE, commitSnapshot, createBaseSnapshot, resolveSnapshot, snapshotFiles, snapshotPaths } from "#core/snapshot";
import { adoptWorkStore } from "#work/store-journal";
import { mountBlockTree } from "#execution/block-tree";
import { credentialObjects } from "#install/release-21-1-migration";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";

/**
 * #93 (21.1.0, S2): sin git, las credenciales son entorno, no contenido, como lo
 * son con git porque lo ignora. La instantánea no mide ni congela un fichero de
 * entorno o de clave privada (`CREDENTIAL_NAMES`, el núcleo de `SENSITIVE_NAMES`),
 * el árbol del bloque lo copia como copia lo instalado, y `upgrade` borra de
 * `objects/` lo que sólo guardaba credenciales.
 */

async function write(root, path, content) {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-credentials-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  await write(root, "app.js", "app\n");
  await write(root, ".env", "API_KEY=base\n");
  await write(root, "config/.env.production", "API_KEY=prod\n");
  await write(root, "keys/id_rsa", "-----BEGIN OPENSSH PRIVATE KEY-----\n");
  await write(root, "src/auth/tokens.ts", "export const tokens = [];\n");
  return root;
}

/** Una cabeza escrita por una versión anterior, que medía y congelaba `.env` y no llevaba diario del almacén (I2, 21.1.0). */
async function legacyHead(root, paths) {
  const { objects, snapshots, head } = snapshotPaths(root);
  const files = {};
  for (const path of paths) {
    const bytes = await readFile(join(root, path));
    files[path] = sha256(bytes);
    await mkdir(objects, { recursive: true });
    await writeFile(join(objects, files[path]), bytes);
  }
  const body = { schema_version: "1.0.0", parent: null, message: "base de antes", created_at: new Date().toISOString(), files };
  const snapshot = { id: sha256(body), tree: sha256(files), ...body };
  await mkdir(snapshots, { recursive: true });
  await writeFile(join(snapshots, `${snapshot.id}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  await writeFile(head, `${snapshot.id}\n`);
  await rm(join(snapshotPaths(root).directory, "journal"), { recursive: true, force: true });
  return snapshot;
}

test("las credenciales son el núcleo de los nombres sensibles: entornos y claves, no el código que habla de tokens", () => {
  for (const name of [".env", ".env.production", ".env.example", "id_rsa", "id_ed25519.pub", "private_key.pem"]) {
    assert.equal(CREDENTIAL_NAMES.test(name), true, name);
    assert.equal(SENSITIVE_NAMES.test(name), true, `${name} sigue siendo sensible`);
  }
  for (const name of ["tokens.ts", "cookies.js", "secrets.py", "credentials.ts"]) {
    assert.equal(CREDENTIAL_NAMES.test(name), false, `${name} es código: se mide y se congela`);
    assert.equal(SENSITIVE_NAMES.test(name), true, `${name} sigue fuera de los briefs`);
  }
  for (const name of ["environment.ts", "env.js", "app.js"]) assert.equal(CREDENTIAL_NAMES.test(name), false, name);
});

test("none: la base no mide credenciales, congelarlas se rechaza con el remedio y el código con nombre de tokens sí se congela", async (t) => {
  const root = await project(t);
  const base = await createBaseSnapshot(root);
  assert.deepEqual(Object.keys(base.files).sort(), ["app.js", "src/auth/tokens.ts"]);
  await write(root, ".env", "API_KEY=cambiada\n");
  assert.deepEqual(await scmFor(root).workingTreePaths(), [], "un .env cambiado no es un cambio, como con git");
  await assert.rejects(commitSnapshot(root, [".env", "app.js"], "x"),
    /SCM-PATH-EXCLUDED: \.env es un fichero de credenciales.*entorno/s);
  await write(root, "src/auth/tokens.ts", "export const tokens = [1];\n");
  await commitSnapshot(root, ["src/auth/tokens.ts"], "feat: tokens");
  assert.equal(existsSync(snapshotPaths(root).objects) && readdirSync(snapshotPaths(root).objects).length, 1);
  assert.equal(scmFor(root).isIgnored(".env"), true);
  assert.equal(scmFor(root).isIgnored("src/auth/tokens.ts"), false);
});

test("none: una cabeza vieja que lista .env se lee sin él, y el bloque se juzga con el .env cambiado", async (t) => {
  const root = await project(t);
  await legacyHead(root, ["app.js", ".env", "config/.env.production"]);
  await adoptWorkStore(root, { store: SCM_STORE }); // lo que hace upgrade con un almacén sin diario
  await rm(join(snapshotPaths(root).objects), { recursive: true, force: true });
  await write(root, ".env", "API_KEY=cambiada\n");
  assert.deepEqual(Object.keys(snapshotFiles(root, resolveSnapshot(root, "HEAD"))), ["app.js"]);
  const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, ".env"), "utf8"), "API_KEY=cambiada\n", "el entorno se copia como lo que git ignora");
  assert.equal(await readFile(join(tree.path, "config", ".env.production"), "utf8"), "API_KEY=prod\n");
  assert.equal(await readFile(join(tree.path, "keys", "id_rsa"), "utf8"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
  assert.equal(await readFile(join(tree.path, "app.js"), "utf8"), "app\n");
});

test("upgrade: borra de objects/ lo que sólo guardaba credenciales, sin tocar lo compartido ni copiarlo al backup", async (t) => {
  const root = await project(t);
  // Un objeto compartido: un .env con el mismo contenido que un fichero de código.
  await write(root, "config/defaults.txt", "API_KEY=prod\n");
  await legacyHead(root, ["app.js", ".env", "config/.env.production", "config/defaults.txt"]);
  const { objects } = snapshotPaths(root);
  const migration = await credentialObjects(root);
  assert.deepEqual(migration.retirements.map((entry) => entry.relative_path), [`.Nilo/scm/objects/${sha256("API_KEY=base\n")}`]);
  assert.ok(migration.retirements.every((entry) => entry.backup === false && entry.path === join(objects, entry.relative_path.split("/").at(-1))));
  assert.deepEqual(migration.report, { removed: 1, paths: [".env"] });
  assert.deepEqual(await credentialObjects(join(root, "sin-scm")), { retirements: [], report: null });
});

test("upgrade --apply: el objeto de .env desaparece de .Nilo entero, también del backup, y el .env de trabajo sigue", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-credentials-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, "app.js", "app\n");
  await write(root, ".env", "API_KEY=secreta\n");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Credenciales", scm: "none" }));
  await legacyHead(root, ["app.js", ".env"]);
  const digest = sha256("API_KEY=secreta\n");
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.scm_credentials.paths, [".env"]);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true, JSON.stringify(applied.errors ?? applied));
  assert.equal(existsSync(join(snapshotPaths(root).objects, digest)), false);
  assert.equal(existsSync(join(snapshotPaths(root).objects, sha256("app\n"))), true);
  const copies = readdirSync(join(root, ".Nilo"), { recursive: true }).filter((path) => String(path).replaceAll("\\", "/").endsWith(digest));
  assert.deepEqual(copies, [], "ninguna copia de la credencial en .Nilo");
  assert.equal(await readFile(join(root, ".env"), "utf8"), "API_KEY=secreta\n");
  assert.equal((await applyUpgrade({ project: root })).scm_credentials, undefined, "la segunda vez no queda nada");
});
