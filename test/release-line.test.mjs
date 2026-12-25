import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { compareReleases, releaseAtLeast } from "#core/release-order";
import { RELEASE_LINE, VERSION } from "#core/version";
import { previousReleaseTag } from "#validation/release-documentation";

/**
 * L1 (1.0.22): la numeración empieza una línea nueva. 1.0.22 va después de 22.8.0
 * porque el manifest dice su línea (`product.release_line`), no porque el número lo
 * diga; y la release anterior es el tag más cercano en la historia, sea `v*` o
 * `nilo@*`, no el de número más alto.
 */

const old = (version) => ({ version });
const line1 = (version) => ({ version, line: "1" });

test("toda release de la línea antigua va antes que cualquiera de la línea 1, y dentro de cada línea manda semver", () => {
  const ordered = [old("11.0.0"), old("13.2.0"), old("22.8.0"), line1("1.0.22"), line1("1.0.23"), line1("1.1.0")];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) {
      const expected = Math.sign(i - j);
      assert.equal(Math.sign(compareReleases(ordered[i], ordered[j])), expected, `${JSON.stringify(ordered[i])} vs ${JSON.stringify(ordered[j])}`);
    }
  }
  assert.equal(releaseAtLeast(line1("1.0.22"), old("11.0.0")), true);
  assert.equal(releaseAtLeast(old("1.0.22"), old("11.0.0")), false, "sin línea, 1.0.22 es de la línea antigua: la línea sale del campo");
  assert.equal(releaseAtLeast(line1("x"), old("0.0.0")), false, "ilegible sigue sin alcanzar ningún mínimo");
});

test("esta versión es de la línea 1", () => {
  assert.equal(RELEASE_LINE, "1");
  assert.ok(compareReleases({ version: VERSION, line: RELEASE_LINE }, old("22.8.0")) > 0);
});

async function installed(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-release-line-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Línea", scm: "none" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const setProduct = async (product) => {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, `${JSON.stringify({ ...manifest, product: { name: "nilo-cli", ...product } }, null, 2)}\n`, "utf8");
  };
  return { root, manifestPath, setProduct };
}

test("init escribe la línea de la release en el manifest", async (t) => {
  const { manifestPath } = await installed(t);
  const { product } = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.deepEqual(product, { name: "nilo-cli", version: VERSION, release_line: RELEASE_LINE });
});

test("upgrade sube un proyecto de la línea antigua (11.0.0, 13.x, 22.8.0) y uno de la línea 1, y deja la línea en el manifest", async (t) => {
  const { root, manifestPath, setProduct } = await installed(t);
  for (const product of [{ version: "11.0.0" }, { version: "13.2.0" }, { version: "22.8.0" }, { version: "1.0.22", release_line: "1" }, { version: "1.0.23", release_line: "1" }]) {
    await setProduct(product);
    await applyUpgrade({ project: root, apply: true });
    const after = JSON.parse(await readFile(manifestPath, "utf8")).product;
    assert.deepEqual(after, { name: "nilo-cli", version: VERSION, release_line: RELEASE_LINE }, JSON.stringify(product));
  }
});

test("upgrade rechaza un manifest sin versión o de antes de 11.0.0, también un 1.0.x sin línea, y remite al tarball 12.x", async (t) => {
  const { root, setProduct } = await installed(t);
  for (const product of [{}, { version: "10.1.0" }, { version: "1.0.22" }]) {
    await setProduct(product);
    await assert.rejects(applyUpgrade({ project: root, apply: true }), (error) => {
      assert.match(error.message, /^UPGRADE-FROM-TOO-OLD: /);
      assert.doesNotMatch(error.message, /npx -y nilo-cli@12/, "npm no tiene la 12.x");
      assert.match(error.message, /tarball de la numeración anterior \(12\.x\)/);
      return true;
    }, JSON.stringify(product));
  }
});

async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-release-tags-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
  let n = 0;
  const commit = async () => { n += 1; await writeFile(join(root, "f.txt"), `${n}\n`); git("add", "."); git("commit", "-qm", `c${n}`); };
  return { root, git, commit };
}

test("la release anterior es el tag más cercano en la historia: sólo v*, los dos tipos mezclados y sólo nilo@*", async (t) => {
  const onlyV = await repo(t);
  await onlyV.commit(); onlyV.git("tag", "v22.7.0");
  await onlyV.commit(); onlyV.git("tag", "-a", "v22.8.0", "-m", "22.8.0");
  await onlyV.commit();
  assert.equal(previousReleaseTag(onlyV.root), "v22.8.0");

  const mixed = await repo(t);
  await mixed.commit(); mixed.git("tag", "-a", "v22.8.0", "-m", "22.8.0");
  await mixed.commit(); mixed.git("tag", "-a", "nilo@1.0.22", "-m", "1.0.22");
  await mixed.commit();
  assert.equal(previousReleaseTag(mixed.root), "nilo@1.0.22", "el número más alto (v22.8.0) no es la release anterior");

  const onlyNilo = await repo(t);
  await onlyNilo.commit(); onlyNilo.git("tag", "-a", "nilo@1.0.22", "-m", "1.0.22");
  await onlyNilo.commit(); onlyNilo.git("tag", "nilo@1.0.23");
  await onlyNilo.commit(); onlyNilo.git("tag", "otra-cosa");
  assert.equal(previousReleaseTag(onlyNilo.root), "nilo@1.0.23", "un tag que no es de release no cuenta");

  const none = await repo(t);
  await none.commit();
  assert.throws(() => previousReleaseTag(none.root), /RELEASE_DOCUMENTATION_BASE_MISSING/);
});
