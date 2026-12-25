import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { buildWorkspaceGraph } from "#execution/workspace-graph";
import { auditValidationPlan } from "#quality/audit-validations";
import { workingManifest } from "#core/snapshot";
import { scmFor } from "#core/scm";
import { harnessPaths } from "#core/paths";
import { projectTree } from "#core/project-boundary";

/**
 * Un directorio que Nilo no puede leer (#89, 18.0.1): el volumen de datos de un
 * Postgres en Docker, los adjuntos de otro servicio. Todo recorrido del
 * contenido del proyecto lo salta y mide el resto: el grafo de paquetes que
 * pide la auditoría de bloque, la instantánea sin git y los repos anidados. La
 * familia es la de cualquier punto del árbol: en la raíz, anidado, dentro de un
 * repo anidado y junto a lo que sí se mide.
 */

const root = process.platform !== "win32" && process.getuid?.() === 0;

/** Quita el permiso de listar `directory`, como lo hace el sistema de verdad, y devuelve cómo devolverlo. */
function denyRead(directory) {
  if (process.platform === "win32") {
    const user = userInfo().username;
    execFileSync("icacls", [directory, "/deny", `${user}:(RD)`], { stdio: "ignore" });
    return () => execFileSync("icacls", [directory, "/remove:d", user], { stdio: "ignore" });
  }
  execFileSync("chmod", ["000", directory]);
  return () => execFileSync("chmod", ["755", directory]);
}

const UNREADABLE = ["volumes/db", "_infra/mdm/volumes/db", "svc/storage/uploads"];

async function fixture(t) {
  const project = await mkdtemp(join(tmpdir(), "nilo-tree-"));
  const restores = [];
  t.after(async () => { for (const restore of restores) restore(); await rm(project, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["init", "-q", join(project, "svc")]);
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "raiz" }));
  await mkdir(join(project, "app"), { recursive: true });
  await writeFile(join(project, "app", "package.json"), JSON.stringify({ name: "@acme/app" }));
  await writeFile(join(project, "svc", "package.json"), JSON.stringify({ name: "svc" }));
  await mkdir(join(project, "svc", "inner"), { recursive: true });
  execFileSync("git", ["init", "-q", join(project, "svc", "inner")]);
  for (const path of UNREADABLE) {
    await mkdir(join(project, path), { recursive: true });
    await writeFile(join(project, path, "package.json"), JSON.stringify({ name: `oculto-${path}` }));
    await writeFile(join(project, path, "PG_VERSION"), "16");
  }
  for (const path of UNREADABLE) restores.push(denyRead(join(project, path)));
  return project;
}

test("el grafo de paquetes salta los directorios ilegibles y lista los demás", { skip: root && "root lee todo" }, async (t) => {
  const project = await fixture(t);
  const graph = await buildWorkspaceGraph(project);
  assert.deepEqual(graph.packages.map((entry) => entry.name).sort(), ["@acme/app", "raiz", "svc"]);
});

test("la auditoría de bloque resuelve sus validaciones con directorios ilegibles en el árbol", { skip: root && "root lee todo" }, async (t) => {
  const project = await fixture(t);
  const config = { quality: { validations: [{ id: "suite", category: "unit", command: "node --version", scope: "@acme/app" }] } };
  const plan = await auditValidationPlan(project, config, [{ id: "i/U-000", risk: "medium" }]);
  assert.deepEqual(plan.validations.map((entry) => [entry.id, entry.cwd]), [["suite", "app"]]);
});

test("la instantánea sin git mide lo legible y salta lo ilegible", { skip: root && "root lee todo" }, async (t) => {
  const project = await fixture(t);
  const files = Object.keys(workingManifest(project));
  assert.ok(files.includes("package.json") && files.includes("app/package.json"));
  assert.ok(!files.some((path) => UNREADABLE.some((denied) => path.startsWith(`${denied}/`))));
});

test("los repos anidados se encuentran aunque haya directorios ilegibles", { skip: root && "root lee todo" }, async (t) => {
  const project = await fixture(t);
  assert.deepEqual(scmFor(project).repositories().map((entry) => entry.path), [".", "svc", "svc/inner"]);
});

test("CE1: qué carpeta es otra instalación o un repo sale del listado, y las rutas de una raíz se montan una vez", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tree-markers-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  for (const path of ["app/.git", "app/lib/.git", "otra/.Nilo", "otra/src", "a-medias/.Nilo", "a-medias/src", "suelta"]) await mkdir(join(parent, path), { recursive: true });
  await writeFile(join(parent, "otra", ".Nilo", "config.json"), "{}\n");
  // Un repo cuyo `.git` es un fichero (un submódulo o un worktree) también es un repo.
  await writeFile(join(parent, "suelta", ".git"), "gitdir: ../x\n");
  const tree = projectTree(parent);
  assert.deepEqual(tree.repositories, ["app", "app/lib", "suelta"]);
  assert.deepEqual(tree.directories, ["a-medias", "a-medias/src", "app", "app/lib", "suelta"], "otra instalación mide lo suyo; un .Nilo sin configuración no lo es");
  assert.deepEqual(projectTree(parent, { stopAt: [".git"] }).directories, ["a-medias", "a-medias/src", "otra", "otra/src"]);

  assert.equal(harnessPaths(parent), harnessPaths(parent));
  assert.notEqual(harnessPaths(parent), harnessPaths(join(parent, "app")));
  assert.throws(() => { harnessPaths(parent).config = "otra"; }, TypeError, "nadie cambia las rutas de los demás");
});
