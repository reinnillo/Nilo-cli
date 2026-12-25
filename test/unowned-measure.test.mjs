import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { pathMatchesPattern, compilePathPattern } from "#execution/code-unit";
import { reservationCovers, reservationsMatcher } from "#work/reservations";
import { applyNextEffects, nextAction, nextDecision, nextDetail } from "#work/next";
import { readUnownedMeasure, unownedMeasurePath } from "#work/unowned-changes";
import { autonomyHook } from "#agents/relay";

/**
 * RD2 (1.6.0): lo sin dueño (S1, 9.0.0) se mide al cerrar el turno y `next`
 * enseña la última medida con su hora. Hasta 1.5.0 cada `next` recorría el
 * árbol sin git con un `stat` por fichero (6 s de CPU por mensaje en un
 * proyecto real) y reescribía la caché de fechas de las instantáneas dentro de
 * una decisión que sólo debía leer.
 */

const FILES = 40;

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-sin-duenyo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const created = join(parent, "trabajo");
  await mkdir(join(created, "docs"), { recursive: true });
  await writeFile(join(created, "docs", "base.md"), "base\n", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Sin dueño", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(join(root, "sueltos"), { recursive: true });
  for (let index = 0; index < FILES; index += 1) await writeFile(join(root, "sueltos", `n${index}.md`), `nota ${index}\n`, "utf8");
  return root;
}

/** Cuántos `stat` caen en ficheros de `sueltos/`: el recorrido del árbol sin git los hace uno por fichero. */
async function statsOf(root, run) {
  const original = fs.statSync;
  const folder = `${join(root, "sueltos")}${sep}`;
  let stats = 0;
  fs.statSync = function counted(path, ...rest) {
    if (String(path).startsWith(folder)) stats += 1;
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  try { return { result: await run(), stats }; } finally { fs.statSync = original; syncBuiltinESMExports(); }
}

/** Ruta, tamaño y mtime de cada fichero de `.Nilo/`, también la caché de las instantáneas. */
async function footprint(root) {
  const files = {};
  for (const entry of (await readdir(join(root, ".Nilo"), { recursive: true, withFileTypes: true })).filter((file) => file.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path);
    files[path] = `${info.size}:${info.mtimeMs}`;
  }
  return files;
}

test("RD2: next no recorre el árbol ni escribe nada; sin medida no inventa lo sin dueño", async (t) => {
  const root = await proyecto(t);
  const before = await footprint(root);
  const { result, stats } = await statsOf(root, () => nextAction({ project: root }));
  assert.equal(stats, 0, `next hizo ${stats} stat sobre el árbol`);
  assert.equal(result.unowned, undefined, "nunca se midió: no hay nada que enseñar");
  assert.deepEqual(await footprint(root), before, "decidir no escribe, tampoco la caché de las instantáneas");
});

test("RD2: el cierre del turno mide en vivo y lo guarda; next enseña esa medida con su hora sin volver a medir", async (t) => {
  const root = await proyecto(t);
  const { stats: measured } = await statsOf(root, () => autonomyHook({ project: root, input: { hook_event_name: "Stop", session_id: "S-turno" } }));
  assert.ok(measured >= FILES, `el cierre del turno recorrió el árbol (${measured} stat)`);
  const stored = await readUnownedMeasure(root);
  assert.equal(stored.total, FILES);
  assert.ok(Number.isFinite(Date.parse(stored.measured_at)));
  const { result, stats } = await statsOf(root, () => nextAction({ project: root }));
  assert.equal(stats, 0);
  assert.deepEqual(result.unowned, { total: FILES, paths: stored.paths, measured_at: stored.measured_at });
  assert.equal(result.unowned.paths.length, 10, "lista diez y cuenta el resto");
  // Lo que se escribe después no aparece hasta la siguiente medida: la hora dice de cuándo es.
  await writeFile(join(root, "otro.md"), "después\n", "utf8");
  assert.equal((await nextAction({ project: root })).unowned.total, FILES);
});

test("RD2: next --detail unowned mide en vivo y guarda la medida como efecto, no al decidir", async (t) => {
  const root = await proyecto(t);
  const { result: { payload, effects }, stats } = await statsOf(root, () => nextDecision({ project: root, liveUnowned: true }));
  assert.ok(stats >= FILES, "se midió el árbol");
  assert.equal(nextDetail(payload, "unowned").unowned.total, FILES);
  assert.equal(fs.existsSync(unownedMeasurePath(root)), false, "la decisión no escribió la medida");
  await applyNextEffects(root, effects);
  assert.equal((await readUnownedMeasure(root)).total, FILES);
  assert.deepEqual(JSON.parse(await readFile(unownedMeasurePath(root), "utf8")).measured_at, payload.unowned.measured_at);
});

test("RD2: probar rutas contra los patrones compilados da lo mismo que la regla de cada reserva", () => {
  const patterns = ["src", "src/", "src/**", "src/**/*.mjs", "**/*.md", "docs/*.md", "a?c/x", "**", "*.json", "apps/web/**", "lib/**/test/*.mjs", "", "src\\win"];
  const paths = ["src", "src/a.mjs", "src/x/y/z.mjs", "src2/a.mjs", "docs/a.md", "docs/x/a.md", "README.md", "abc/x", "abbc/x", "package.json",
    "apps/web/a.ts", "apps/webx/a.ts", "lib/test/a.mjs", "lib/a/b/test/a.mjs", "src/win", "src\\win\\a", "", "carpeta con espacio/ñ.md"];
  for (const pattern of patterns) {
    const compiled = compilePathPattern(pattern);
    for (const path of paths) assert.equal(compiled(path), pathMatchesPattern(path, pattern), `${JSON.stringify(path)} contra ${JSON.stringify(pattern)}`);
  }
  const reservations = [{ patterns: ["src/**", "docs/*.md"] }, { patterns: ["apps/web/**"] }, { patterns: [] }, {}];
  const covered = reservationsMatcher(reservations);
  for (const path of paths) assert.equal(covered(path), reservations.some((reservation) => reservationCovers(reservation, path)), JSON.stringify(path));
});
