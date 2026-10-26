import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { outsideProject } from "#core/project-boundary";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { writeDecision } from "#work/reservations";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";
import { installationsFixture } from "./support/installations.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";

/**
 * El límite del repo (L1, 11.0.0): una unit y su `code_unit` sólo
 * escriben en su proyecto. La familia de rutas es la de cualquier escritor: una
 * relativa que sale con `..`, una absoluta de un hermano, una absoluta del propio
 * repo, `./x` y una con `..` que vuelve dentro. Leer el ecosistema sigue
 * permitido.
 */

const eco = () => installationsFixture([{ dir: "service-a", name: "Service A" }, { dir: "rrhh", name: "rrhh" }], { prefix: "nilo-boundary-" });

test("outsideProject decide la familia de rutas: fuera lo que sale del repo, dentro lo que vuelve a él", async (t) => {
  const { root, paths, cleanup } = await eco(); t.after(cleanup);
  const project = paths["service-a"];
  const family = [
    ["../rrhh/src/x.mjs", true], ["src/../../rrhh/x.mjs", true], ["..", true], ["", true],
    [join(paths.rrhh, "src", "x.mjs"), true], [join(root, "otro.txt"), true],
    [`${paths.rrhh.replaceAll("\\", "/")}/src/x.mjs`, true],
    [join(project, "src", "x.mjs"), false], [project, false], ["./src/x.mjs", false], ["src/../lib/x.mjs", false],
    ["src/**", false], [".", false],
  ];
  for (const [path, outside] of family) assert.equal(outsideProject(project, path), outside, JSON.stringify(path));
  // Un hermano cuyo nombre empieza como el proyecto no es el proyecto.
  assert.equal(outsideProject(project, `${project}-copia/x.mjs`), true);
});

const unit = (project, writeSet, readSet = ["src/**"]) => addAuthorizedWorkItem({ project,
  goal: "Entregar el cambio declarado en el alcance de la unit", risk: "low", readSet, writeSet,
  acceptance: ["El cambio existe"], tests: ['node -e "process.exit(0)"'] });

test("work:add rechaza escribir fuera del proyecto con WRITE-OUTSIDE-PROJECT y el remedio; dentro se admite", async (t) => {
  const { paths, cleanup } = await eco(); t.after(cleanup);
  const project = paths["service-a"];
  for (const writeSet of [["../rrhh/src/x.mjs"], ["src/../../rrhh/x.mjs"], ["src/a.mjs", "../rrhh/**"]]) {
    await assert.rejects(unit(project, writeSet), (error) => /WRITE-OUTSIDE-PROJECT: .*sale de la instalación/.test(error.message)
      && /una unit sólo escribe/.test(error.message), JSON.stringify(writeSet));
  }
  // Una ruta absoluta no es una forma de write_set, esté donde esté: tampoco abre la vía.
  await assert.rejects(unit(project, [join(paths.rrhh, "x.mjs")]), /no absoluta/);
  assert.deepEqual((await listWorkItems(project)).length, 0, "ningún rechazo escribe una unit");
  for (const writeSet of [["./src/a.mjs"], ["src/../lib/a.mjs"], ["src/**"]]) {
    const created = await unit(project, writeSet);
    assert.ok(created.id, JSON.stringify(writeSet));
  }
});

test("un code_unit cuyo alcance de escritura sale del proyecto no se crea", async (t) => {
  const { paths, cleanup } = await eco(); t.after(cleanup);
  const project = paths["service-a"];
  const codeUnit = { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, write_paths: ["src/**", "../rrhh/db/099.sql"] } };
  await assert.rejects(addAuthorizedWorkItem({ project, kind: "code", codeUnit, risk: "low",
    goal: "Escribir la migración en el servicio hermano", readSet: ["src/**"], writeSet: ["src/**", "../rrhh/db/**"],
    acceptance: codeUnit.acceptance.checks, tests: [codeUnit.acceptance.test_command], assignedRole: "developer" }),
  (error) => /WRITE-OUTSIDE-PROJECT/.test(error.message) && /\.\.\/rrhh\/db\/099\.sql/.test(error.message));
  assert.equal((await listWorkItems(project)).length, 0);
});

test("work:update no lleva el write_set fuera del proyecto y no escribe nada", async (t) => {
  const { paths, cleanup } = await eco(); t.after(cleanup);
  const project = paths["service-a"];
  const { id } = await unit(project, ["src/a.mjs"]);
  const before = await readFile((await getWorkItem(project, id)).path, "utf8");
  for (const writeSet of [["../rrhh/src/x.mjs"], ["src/../../rrhh/x.mjs"]]) {
    await assert.rejects(updateAuthorizedUnit({ project, id, spec: { write_set: writeSet }, reason: "El plan cambió de repo" }),
      /WRITE-OUTSIDE-PROJECT/, JSON.stringify(writeSet));
  }
  assert.equal(await readFile((await getWorkItem(project, id)).path, "utf8"), before);
});

test("una unit que ya escribía fuera antes de 11.0.0 se sigue leyendo", async (t) => {
  const { paths, cleanup } = await eco(); t.after(cleanup);
  const project = paths["service-a"];
  const { id } = await unit(project, ["src/a.mjs"]);
  const { path } = await getWorkItem(project, id);
  const stored = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...stored, write_set: ["../rrhh/src/x.mjs"] }, null, 2)}\n`);
  assert.deepEqual((await getWorkItem(project, id)).item.write_set, ["../rrhh/src/x.mjs"]);
  assert.equal((await listWorkItems(project)).length, 1);
});

// C2 (#86): las instalaciones se anidan. Una instalación hija es otra aunque esté
// bajo la raíz; un repo Git anidado es de la instalación desde 16.0.0 (U3).
test("una ruta dentro de una instalación anidada es de otra: work:add y el gate la rechazan; un repo anidado se escribe", async (t) => {
  const { root, cleanup } = await installationsFixture([{ dir: ".", name: "ITResolve" }, { dir: "RRHH", name: "RRHH" }], { prefix: "nilo-nested-" });
  t.after(cleanup);
  await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });
  await mkdir(join(root, "vendor", "propio"), { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const servicio = [["RRHH/src/x.mjs"], ["./RRHH/x.mjs"], ["RRHH/**"], ["src/../RRHH/db/**"]];
  for (const writeSet of servicio) {
    await assert.rejects(unit(root, writeSet), /WRITE-OUTSIDE-PROJECT/, JSON.stringify(writeSet));
  }
  for (const writeSet of [["src/x.mjs"], ["vendor/propio/x.js"], ["vendor/*.js"], ["docs/**"], ["vendor/lib/x.js"], ["vendor/lib/**"]]) {
    assert.ok((await unit(root, writeSet)).id, JSON.stringify(writeSet));
  }
  for (const path of [join(root, "RRHH", "src", "x.mjs"), "RRHH/x.mjs"]) {
    const verdict = await writeDecision(root, path, { record: true });
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /^WRITE-OUTSIDE-PROJECT: /, path);
  }
  for (const path of [join(root, "src", "x.mjs"), join(root, "vendor", "lib", "x.js")]) {
    assert.doesNotMatch((await writeDecision(root, path, { record: true })).reason, /WRITE-OUTSIDE-PROJECT/, path);
  }
});
