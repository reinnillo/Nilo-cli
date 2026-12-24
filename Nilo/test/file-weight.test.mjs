import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { countLines, deliveryWeight, fileWeight, unitHistoryWeight } from "#execution/file-weight";
import { initRepository } from "./support/git-repo.mjs";

// R1 (22.8.0): el peso de lo que toca una unit tiene un solo dueño. Lo leen la
// talla (T1), la entrega, la inspección (C1), la planificación (F2) y
// `structure:check` (E1).

const lines = (count) => Array.from({ length: count }, (_, index) => `línea ${index}`).join("\n") + "\n";

async function repository(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-weight-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = initRepository(root);
  await mkdir(join(root, "src"), { recursive: true });
  return { root, git };
}

test("countLines cuenta la última línea sin salto y no cuenta los binarios", () => {
  assert.equal(countLines(Buffer.from("")), 0);
  assert.equal(countLines(Buffer.from("a\nb\n")), 2);
  assert.equal(countLines(Buffer.from("a\nb")), 2);
  assert.equal(countLines(Buffer.from([0x89, 0x50, 0x00, 0x0a])), null);
  assert.equal(countLines(null), null);
});

test("fileWeight pesa lo que existe y deja fuera lo ignorado, lo binario y lo ausente", async (t) => {
  const { root } = await repository(t);
  await writeFile(join(root, ".gitignore"), "dist/\n");
  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, "dist", "bundle.js"), lines(900));
  await writeFile(join(root, "src", "a.js"), lines(12));
  await writeFile(join(root, "src", "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  assert.deepEqual(fileWeight(root, ["src/a.js", "src/logo.png", "dist/bundle.js", "src/falta.js"]), [{ path: "src/a.js", lines: 12 }]);
});

test("deliveryWeight da el estado y las líneas antes y después de cada ruta: nuevo, cambiado, borrado y renombrado", async (t) => {
  const { root, git } = await repository(t);
  await writeFile(join(root, "src", "crece.js"), lines(10));
  await writeFile(join(root, "src", "se-va.js"), lines(5));
  await writeFile(join(root, "src", "viejo.js"), lines(7));
  git("add", "-A"); git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(join(root, "src", "crece.js"), lines(40));
  await rm(join(root, "src", "se-va.js"));
  git("mv", "src/viejo.js", "src/nuevo-nombre.js");
  await writeFile(join(root, "src", "nace.js"), lines(3));
  const { stat, files } = await deliveryWeight(root, base, ["src/crece.js", "src/se-va.js", "src/viejo.js", "src/nuevo-nombre.js", "src/nace.js"]);
  assert.match(stat, /crece\.js/);
  assert.deepEqual(files, [
    { path: "src/crece.js", status: "changed", lines_before: 10, lines_after: 40 },
    { path: "src/nace.js", status: "created", lines_before: null, lines_after: 3 },
    { path: "src/nuevo-nombre.js", status: "created", lines_before: null, lines_after: 7 },
    { path: "src/se-va.js", status: "deleted", lines_before: 5, lines_after: null },
    { path: "src/viejo.js", status: "deleted", lines_before: 7, lines_after: null },
  ]);
});

test("deliveryWeight mide en el repo anidado que contiene la ruta", async (t) => {
  const { root, git } = await repository(t);
  const nested = join(root, "web");
  await mkdir(join(nested, "src"), { recursive: true });
  const inner = initRepository(nested);
  await writeFile(join(nested, "src", "App.jsx"), lines(20));
  inner("add", "-A"); inner("commit", "-q", "-m", "base web");
  await writeFile(join(root, ".gitignore"), "web/\n");
  git("add", "-A"); git("commit", "-q", "-m", "raíz");
  const { scmFor } = await import("#core/scm");
  const base = await scmFor(root).headId();
  await writeFile(join(nested, "src", "App.jsx"), lines(26));
  assert.deepEqual((await deliveryWeight(root, base, ["web/src/App.jsx"])).files,
    [{ path: "web/src/App.jsx", status: "changed", lines_before: 20, lines_after: 26 }]);
});

test("unitHistoryWeight cuenta las units que tocaron cada archivo y su serie desde sus commits", async (t) => {
  const { root, git } = await repository(t);
  const commits = [];
  for (const [unit, size] of [["UNIT-A", 345], ["UNIT-B", 700], ["UNIT-C", 1671]]) {
    await writeFile(join(root, "src", "UsoFotos.jsx"), lines(size));
    git("add", "-A"); git("commit", "-q", "-m", unit);
    commits.push({ unit, sha: git("rev-parse", "HEAD") });
  }
  const runs = join(root, ".Nilo", "runtime", "code-runs");
  await mkdir(join(runs, "archive"), { recursive: true });
  await mkdir(join(runs, "logs"), { recursive: true });
  await writeFile(join(runs, "logs", "UNIT-A.jsonl"), "{}\n");
  const run = ({ unit, sha }, day, extra = {}) => ({ unit_id: unit, run_id: `r-${unit}`, rounds: [{ developer: { weight: extra.weight ?? [] },
    audit: { recorded_at: `2026-11-${day}T10:00:00.000Z`, unit_commit: { sha, paths: ["src/UsoFotos.jsx"] } } }] });
  await writeFile(join(runs, "UNIT-A.json"), JSON.stringify(run(commits[0], "01")));
  await writeFile(join(runs, "UNIT-B.json"), JSON.stringify(run(commits[1], "10")));
  // Un run archivado de la misma unit con el mismo commit no se cuenta dos veces.
  await writeFile(join(runs, "archive", "UNIT-B.r-old.json"), JSON.stringify(run(commits[1], "10")));
  await writeFile(join(runs, "UNIT-C.json"), JSON.stringify(run(commits[2], "20",
    { weight: [{ path: "src/UsoFotos.jsx", lines_before: 700, lines_after: 1671, grew_heavy: true }] })));
  const [entry] = await unitHistoryWeight(root);
  assert.deepEqual(entry.units, ["UNIT-A", "UNIT-B", "UNIT-C"]);
  assert.deepEqual(entry.series.map((point) => point.lines), [345, 700, 1671]);
  assert.deepEqual(entry.grew_heavy, [{ unit: "UNIT-C", at: "2026-11-20T10:00:00.000Z" }]);
  const windowed = await unitHistoryWeight(root, { since: "2026-11-05T00:00:00.000Z" });
  assert.deepEqual(windowed[0].units, ["UNIT-B", "UNIT-C"]);
});

test("sin runs guardados no hay historial", async (t) => {
  const { root } = await repository(t);
  assert.deepEqual(await unitHistoryWeight(root), []);
});
