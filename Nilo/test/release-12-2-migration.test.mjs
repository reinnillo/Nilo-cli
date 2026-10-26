import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";

/**
 * P3 (12.2.0): hasta 12.1.0 cada `cd` de una sesión a una subcarpeta dejaba allí
 * un `.Nilo/runtime/` (`rrhh-service/.Nilo/runtime/context/agents-*.json`).
 * `upgrade` retira los que sólo tienen `runtime/`, con backup, y no toca un
 * `.Nilo/` con otra cosa, ni los de un repo anidado, ni lo que no es del proyecto.
 */

async function put(root, path, content = "{}\n") {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
}

async function proyecto(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-p3-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "rrhh", docsProfile: "minimal" }));
  const stray = ["rrhh-service/.Nilo/runtime/context/agents-42bbc1a0.json", "rrhh-service/src/api/.Nilo/runtime/index/meta.json",
    "rrhh-service/src/api/.Nilo/runtime/index/files.jsonl", "vendor-repo/.Nilo/runtime/context/agents-1.json"];
  for (const path of stray) await put(root, path);
  // Un repo anidado es de la instalación (U3, 16.0.0): lo que dejó allí una sesión también es disperso.
  await mkdir(join(root, "vendor-repo", ".git"), { recursive: true });
  // Lo que no es disperso: un .Nilo con otra cosa, una instalación anidada y lo que el proyecto no mide.
  await put(root, "gobierno/.Nilo/knowledge/README.md", "conocimiento\n");
  await put(root, "gobierno/.Nilo/runtime/x.json");
  await put(root, "otra/.Nilo/config.json");
  await put(root, "otra/.Nilo/runtime/x.json");
  await put(root, "node_modules/pkg/.Nilo/runtime/x.json");
  return { root, stray };
}

test("upgrade retira los .Nilo dispersos que sólo tienen runtime, con backup y rollback, y deja el resto", async (t) => {
  const { root, stray } = await proyecto(t);
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.stray_harness, { removed: ["rrhh-service/.Nilo", "vendor-repo/.Nilo", "rrhh-service/src/api/.Nilo"] });
  assert.deepEqual(preview.actions.filter((action) => action.action === "delete" && action.path.includes("/.Nilo/runtime/")).map((action) => action.path).sort(),
    [...stray].sort());
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(await exists(join(root, "rrhh-service", ".Nilo")), false);
  assert.equal(await exists(join(root, "rrhh-service", "src", "api", ".Nilo")), false);
  assert.equal(await readFile(join(root, "gobierno", ".Nilo", "knowledge", "README.md"), "utf8"), "conocimiento\n");
  for (const kept of ["gobierno/.Nilo/runtime/x.json", "otra/.Nilo/runtime/x.json", "node_modules/pkg/.Nilo/runtime/x.json"]) {
    assert.ok(await exists(join(root, kept)), kept);
  }
  // Un segundo upgrade ya no encuentra nada.
  assert.equal((await applyUpgrade({ project: root })).stray_harness, undefined);
  // El backup los conserva.
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  for (const path of stray) assert.ok(await exists(join(root, path)), path);
});
