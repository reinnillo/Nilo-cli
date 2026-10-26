import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";

/**
 * Varias instalaciones de Nilo bajo una carpeta temporal, una por entrada de
 * `installations`: `{ dir, name }`. `dir: "."` instala en la propia carpeta, y un
 * `dir` con subdirectorios anida una instalación dentro de otra. Desde 16.0.0 no
 * hay ecosistema: cada instalación es su raíz de trabajo.
 */
export async function installationsFixture(installations, { prefix = "nilo-installations-" } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const paths = {};
  for (const { dir, name } of installations) {
    const project = dir === "." ? root : join(root, dir);
    await mkdir(project, { recursive: true });
    await applyInstallPlan(await buildInstallPlan({ project, name, docsProfile: "minimal" }));
    paths[dir] = project;
  }
  return { root, paths, cleanup: () => rm(root, { recursive: true, force: true }) };
}
