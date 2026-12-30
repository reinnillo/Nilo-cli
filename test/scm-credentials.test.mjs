import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { scmFor } from "#core/scm";
import { SENSITIVE_NAMES, coveredContent, credentialIn, credentialPath, exampleWithKey } from "#core/untrusted-text";
import { secretFiles } from "#chat/secrets";
import { captureCandidate, failedContent, listFailedCandidates, storeFailedCandidate } from "#execution/failed-candidates";
import { scmStatus } from "#install/scm-provider";
import { leftOutside } from "#work/reservations";
import { SCM_STORE, commitSnapshot, createBaseSnapshot, resolveSnapshot, snapshotFiles, snapshotPaths } from "#core/snapshot";
import { adoptWorkStore } from "#work/store-journal";
import { mountBlockTree } from "#execution/block-tree";
import { credentialObjects } from "#install/release-21-1-migration";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";

/**
 * #93 (21.1.0, S2): sin git, las credenciales son entorno, no contenido, como lo
 * son con git porque lo ignora. La instantánea no mide ni congela un fichero de
 * entorno o de clave privada (`credentialPath`),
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
  for (const name of [".env", ".env.production", ".env.local", "config/.env", "id_rsa", "id_ed25519.pub", "private_key.pem"]) {
    assert.equal(credentialPath(name), true, name);
    assert.equal(SENSITIVE_NAMES.test(name.split("/").at(-1)), true, `${name} sigue siendo sensible`);
  }
  for (const name of ["tokens.ts", "cookies.js", "secrets.py", "credentials.ts"]) {
    assert.equal(credentialPath(name), false, `${name} es código: se mide y se congela`);
    assert.equal(SENSITIVE_NAMES.test(name), true, `${name} sigue fuera de los briefs`);
  }
  for (const name of ["environment.ts", "env.js", "app.js"]) assert.equal(credentialPath(name), false, name);
});

// AM2 (1.8.2): un ejemplo dice qué hay que rellenar; es contenido, y sólo deja de serlo si alguien lo rellenó.
const EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist", "api/.env.production.example"];
const BLANK = "# Clave del correo\nMAIL_TOKEN=\nDATABASE_HOST=localhost-interno\nPASSWORD=\"\"\nAPI_KEY=your-api-key-here\nSECRET=<tu clave de verdad>\nTOKEN=${MAIL_TOKEN}\n"
  + "DATABASE_URL=postgres://user:password@localhost:5432/app\nPASSWORD=changeme\n";

test("un ejemplo de configuración no es de credenciales, y lo que lleva dentro dice si se guarda", () => {
  for (const name of EXAMPLES) {
    assert.equal(credentialPath(name), false, `${name} es contenido`);
    assert.equal(exampleWithKey(name, BLANK), null, `${name}: nombres sin valor y valores de relleno`);
    assert.equal(SENSITIVE_NAMES.test(name.split("/").at(-1)), true, `${name} sigue sin citarse`);
  }
  for (const [line, rule] of [["TOKEN=q8Zr71LmPw0x", "assignment"], ["DATABASE_URL=postgres://ana:q8Zr71Lm@db.interno/app", "connection-string"], ["AWS=AKIAABCDEFGHIJKLMNOP", "aws-key"],
    ["-----BEGIN RSA PRIVATE KEY-----", "private-key"]]) {
    assert.equal(exampleWithKey(".env.example", `${BLANK}${line}\n`), rule, line);
  }
  assert.equal(exampleWithKey("src/app.js", "TOKEN=q8Zr71LmPw0x"), null, "sólo se pregunta de un ejemplo");
});

test("none: un ejemplo se mide, se congela y llega al árbol de prueba; los de verdad siguen fuera", async (t) => {
  const root = await project(t);
  await createBaseSnapshot(root);
  for (const name of [...EXAMPLES, ".env.local"]) await write(root, name, BLANK);
  assert.deepEqual((await scmFor(root).workingTreePaths()).sort(), [...EXAMPLES].sort(), "son cambios del proyecto");
  await commitSnapshot(root, EXAMPLES, "docs: ejemplos");
  assert.deepEqual(await scmFor(root).workingTreePaths(), []);
  // Cambiado después sin congelar: el árbol lleva lo guardado, que es contenido, y no la copia de la carpeta, que sería entorno.
  await write(root, ".env.example", "MAIL_TOKEN=\nOTRA=\n");
  const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, ".env.example"), "utf8"), BLANK);
  assert.equal(await readFile(join(tree.path, ".env.local"), "utf8"), BLANK, "el entorno se copia");
});

test("none: tras actualizar, el ejemplo que nadie guardó sigue llegando al árbol de prueba", async (t) => {
  const root = await project(t);
  await write(root, ".env.example", BLANK);
  await legacyHead(root, ["app.js", "src/auth/tokens.ts"]);
  await adoptWorkStore(root, { store: SCM_STORE });
  assert.deepEqual(await scmFor(root).workingTreePaths(), [".env.example"], "aparece como cambio, para guardarlo");
  const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, ".env.example"), "utf8"), BLANK);
});

test("none: un ejemplo con una clave dentro no se guarda, y se dice en cada sitio", async (t) => {
  const root = await project(t);
  await createBaseSnapshot(root);
  await write(root, ".env.example", "TOKEN=q8Zr71LmPw0x\n");
  assert.deepEqual(await scmFor(root).workingTreePaths(), []);
  assert.deepEqual((await scmStatus({ project: root })).withheld, [".env.example"]);
  await assert.rejects(commitSnapshot(root, [".env.example"], "x"), (error) => /SCM-PATH-EXCLUDED: \.env\.example es un ejemplo y lleva dentro lo que parece una clave/.test(error.message)
    && !error.message.includes("q8Zr71LmPw0x"));
  const reservation = { patterns: [".env.example", "app.js"] };
  assert.deepEqual((await leftOutside(root, [["u", reservation]])).get("u"), [".env.example"], "el cierre del bloque lo nombra como lo que quedó fuera");
  await write(root, ".env.example", "TOKEN=\n");
  assert.equal((await scmStatus({ project: root })).withheld, undefined);
  await commitSnapshot(root, [".env.example"], "docs: ejemplo");
  assert.deepEqual((await leftOutside(root, [["u", reservation]])).get("u"), []);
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
  assert.deepEqual(await credentialObjects(join(root, "sin-scm")), { targets: [], retirements: [], report: null });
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

// SE1 (1.8.5): una sola respuesta a «¿esto es una clave?». El chat tapaba `.pem` y `.key` y el almacén los guardaba como código.
const pem = (label) => `-----BEGIN ${label}-----\nMIIBszCCAVmgAwIBAgIUQ0\n-----END ${label}-----\n`;
const COVER = "# Nilo tapa este fichero en el chat, porque guarda claves. El propietario lo permite, en la carpeta del proyecto, con: nilo chat:project --secrets\n";
const KEYS = { ".env": "A=1\n", ".env.production": "A=1\n", "config/.env.local": "A=1\n", "server.key": pem("PRIVATE KEY"), "tls/cadena.pem": `${pem("CERTIFICATE")}${pem("RSA PRIVATE KEY")}`,
  "raro.pem": "esto no se sabe qué es\n", "master.key": "0123456789abcdef0123456789abcdef", "dudoso.pem": `${pem("CERTIFICATE")}passphrase: hola\n`, "id_ecdsa": pem("OPENSSH PRIVATE KEY"), "id_rsa.bak": "x\n",
  "almacen.p12": "\0\u0001", "almacen.pfx": pem("CERTIFICATE"), "private_key.json": "{}\n", "src/private_key.js": `export const key = \`${pem("EC PRIVATE KEY")}\`;\n`, "firma.key": pem("PGP PRIVATE KEY BLOCK"),
  ".env.example": "TOKEN=q8Zr71LmPw0x\n", "tapado.key": COVER };
const CONTENT = { "cert.pem": pem("CERTIFICATE"), "tls/ca.pem": `# Autoridad\nsubject=CN\n${pem("CERTIFICATE")}\n${pem("TRUSTED CERTIFICATE")}`, "publica.key": pem("PUBLIC KEY"), "repo.key": pem("PGP PUBLIC KEY BLOCK"),
  "id_ed25519.pub": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 ana@casa\n", "src/private_key.ts": "export const load = (path) => read(path);\n", "src/tokens.ts": "export {};\n", ".env.sample": "TOKEN=\n", ".env.defaults": "PUERTO=80\n", "keys.json": "{}\n" };

test("SE1: el chat, el almacén, la inspección y lo reprobado dan la misma respuesta para cada fichero", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-keys-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await write(root, ".Nilo/config.json", `${JSON.stringify({ scm: { provider: "none" } })}\n`);
  for (const [path, text] of Object.entries({ ...KEYS, ...CONTENT })) await write(root, path, text);
  const all = Object.keys({ ...KEYS, ...CONTENT });
  const expected = Object.keys(KEYS).sort();
  const covered = (await secretFiles(root)).map((path) => path.slice(root.length + 1).replaceAll("\\", "/")).sort();
  assert.deepEqual(covered, expected, "el chat");
  const base = await createBaseSnapshot(root);
  assert.deepEqual(Object.keys(base.files).sort(), Object.keys(CONTENT).sort(), "la instantánea");
  assert.deepEqual(all.filter((path) => credentialIn(root, path)).sort(), expected, "la inspección");
  const captured = await captureCandidate(root, all);
  assert.deepEqual(captured.omitted.map((entry) => entry.path).sort(), expected, "lo que se guarda de una entrega reprobada");
  for (const path of expected) await assert.rejects(commitSnapshot(root, [path], "x"), /SCM-PATH-EXCLUDED/, path);
  for (const path of Object.keys(CONTENT)) await write(root, path, `${CONTENT[path]}${path.endsWith(".pem") || path.endsWith(".key") ? "" : "\n"}`);
  await commitSnapshot(root, Object.keys(CONTENT), "feat: certificados");
  const objects = await Promise.all(readdirSync(snapshotPaths(root).objects).map((name) => readFile(join(snapshotPaths(root).objects, name), "utf8")));
  assert.equal(objects.some((text) => /PRIVATE KEY|passphrase/.test(text)), false);
});

test("SE1: lo que no se puede leer es una clave, y un entorno de Python llamado .env no", async (t) => {
  const root = await project(t);
  assert.equal(credentialIn(root, "no-esta.pem"), true);
  await mkdir(join(root, "carpeta.key"));
  assert.equal(credentialIn(root, "carpeta.key"), true);
  await rm(join(root, ".env"));
  await write(root, ".env/pyvenv.cfg", "home = /usr\n");
  await write(root, ".env/lib/site.py", "x = 1\n");
  assert.equal((await secretFiles(root)).some((path) => path.includes("site.py") || path.includes("pyvenv")), false);
});

test("SE1: con una clave tapada nada cambia, y la copia falsa no se guarda ni con otro nombre", async (t) => {
  const root = await project(t);
  await write(root, "server.key", pem("PRIVATE KEY"));
  await write(root, "cert.pem", pem("CERTIFICATE"));
  await write(root, "real.conf", "ajustes\n");
  await createBaseSnapshot(root);
  // Lo que ve un turno de chat: el tapado en el sitio de cada clave.
  for (const path of ["server.key", ".env", "real.conf"]) await write(root, path, COVER);
  assert.deepEqual(await scmFor(root).workingTreePaths(), ["real.conf"]);
  await assert.rejects(commitSnapshot(root, ["server.key"], "x"), /SCM-PATH-EXCLUDED/);
  await assert.rejects(commitSnapshot(root, ["real.conf"], "x"), /SCM-PATH-COVERED: real\.conf está tapado/);
  await write(root, "real.conf", "ajustes\n");
  const tree = await mountBlockTree(root, { block: "x/P-000/B-000", units: [] });
  t.after(() => tree.release());
  assert.equal(await readFile(join(tree.path, "cert.pem"), "utf8"), pem("CERTIFICATE"));
  assert.equal(coveredContent(Buffer.from("# Nilo es esto\n\nCorre: nilo chat:project --secrets\n")), false, "un documento que nombra el comando no es un tapado");
});

test("SE1: un certificado que se borra se ve borrado y se congela", async (t) => {
  const root = await project(t);
  await createBaseSnapshot(root);
  await write(root, "cert.pem", pem("CERTIFICATE"));
  await commitSnapshot(root, ["cert.pem"], "feat: certificado");
  await rm(join(root, "cert.pem"));
  assert.deepEqual(await scmFor(root).workingTreePaths(), ["cert.pem"]);
  await commitSnapshot(root, ["cert.pem"], "chore: fuera");
  assert.deepEqual(await scmFor(root).workingTreePaths(), []);
});

test("SE1: upgrade saca las claves que se copiaron con una lista más corta, y deja el certificado", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-scm-keys-upgrade-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of [["app.js", "app\n"], ["server.key", pem("PRIVATE KEY")], ["cert.pem", pem("CERTIFICATE")]]) await write(root, path, text);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Claves", scm: "none" }));
  await legacyHead(root, ["app.js", "server.key", "cert.pem"]);
  const files = [["server.key", pem("PRIVATE KEY")], ["app.js", "malo\n"]].map(([path, text]) => ({ path, sha256: sha256(text), bytes: Buffer.from(text) }));
  await storeFailedCandidate(root, { block: "x/P-000/B-000", base: "b", captured: { files, omitted: [] }, units: [] });
  assert.deepEqual((await applyUpgrade({ project: root })).scm_credentials.paths, ["server.key"]);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true, JSON.stringify(applied.errors ?? applied));
  assert.match(applied.scm_credentials.detail, /conviene cambiar esas claves/);
  const held = [];
  for (const entry of readdirSync(join(root, ".Nilo"), { recursive: true, withFileTypes: true })) if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name), "utf8")).includes("BEGIN PRIVATE KEY")) held.push(entry.name);
  assert.deepEqual(held, [], "ninguna copia de la clave en .Nilo");
  assert.equal(existsSync(join(snapshotPaths(root).objects, sha256(pem("CERTIFICATE")))), true);
  const [record] = await listFailedCandidates(root);
  assert.deepEqual([record.files.map((file) => file.path), record.omitted], [["app.js"], [{ path: "server.key", reason: "credential" }]]);
  assert.equal(String(await failedContent(root, record.files[0])), "malo\n");
  assert.equal((await applyUpgrade({ project: root })).scm_credentials, undefined);
});
