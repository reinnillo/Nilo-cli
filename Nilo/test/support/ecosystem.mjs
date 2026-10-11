import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { initializeKnowledge } from "#knowledge/knowledge";

/**
 * Un ecosistema temporal con un servicio por entrada de `services`:
 * `{ dir, name, version }`. `version` fija la de `.Nilo/manifest.json`, que es la
 * que decide si el servicio admite peticiones, sin depender de la del paquete.
 * `dir: "."` monta Nilo en la propia raíz del ecosistema, y un `dir` con
 * subdirectorios (`rrhh/nomina`) anida un servicio dentro de otro (#86).
 */
export async function ecosystemFixture(services, { prefix = "nilo-ecosystem-", id = "fixture-eco" } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await initializeKnowledge({ project: root, mode: "ecosystem", ecosystemId: id, governanceRoot: "_governance" });
  const paths = {};
  for (const { dir, name, version = "10.1.0" } of services) {
    const project = dir === "." ? root : join(root, dir);
    await mkdir(project, { recursive: true });
    await applyInstallPlan(await buildInstallPlan({ project, name, mode: "ecosystem", docsProfile: "minimal" }));
    await setInstalledVersion(project, version);
    paths[dir] = project;
  }
  return { root, paths, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Fija la versión de Nilo que dice haber montado el proyecto. */
export async function setInstalledVersion(project, version) {
  const path = join(project, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.product = { ...manifest.product, version };
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}
