import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists, harnessPaths } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { createFinding, verifyFindings } from "#governance/findings";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { flowMetrics } from "#runtime/flow-metrics";
import { recordStages, readStageSummary, readStages } from "#runtime/timing-ledger";
import { readUsage, recordUsage, usageLedgerPath } from "#runtime/usage-ledger";
import { claimWorkItem } from "#work/claims";
import { recordHistory } from "#work/history";
import { KEEP_RULES, RETENTION_DAYS, RUNTIME_AREAS } from "#work/runtime-areas";
import { cleanExpired, cleanRuntime } from "#work/runtime-cleanup";
import { archivedUnitLocations } from "#work/unit-storage";
import { UNIT, auditar, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/** RT2 (1.8.0): lo que Nilo guarda tiene plazo; la orden enseña antes de borrar y nunca toca lo que sigue valiendo. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-cleanup-${process.pid}`);
const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date(Date.now() - 2 * RETENTION_DAYS * DAY);

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cleanup-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "limpieza");
  return { root, runtime: harnessPaths(root).runtime };
}

/** Un fichero de `runtime/` que nadie toca desde hace medio año. */
async function old(runtime, path, content = "x".repeat(2000)) {
  const file = join(runtime, path);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  await utimes(file, OLD, OLD);
  return file;
}

/** Cada fichero del proyecto con su tamaño y su fecha. */
async function snapshot(root) {
  const all = await readdir(root, { recursive: true, withFileTypes: true });
  const files = all.filter((entry) => entry.isFile() && !join(entry.parentPath, "").includes(".git"));
  return (await Promise.all(files.map(async (entry) => { const path = join(entry.parentPath, entry.name); const { size, mtimeMs } = await stat(path); return `${path} ${size} ${mtimeMs}`; }))).sort();
}

test("cada área dice hasta cuándo se guarda", () => {
  for (const [name, area] of Object.entries(RUNTIME_AREAS)) assert.ok(Object.hasOwn(KEEP_RULES, area.keep), `${name} no tiene plazo`);
});

test("sin --apply no cambia nada; con él va lo vencido de lo cerrado y se queda lo abierto, lo citado y lo que hay que nombrar", async (t) => {
  const { root, runtime } = await project(t);
  await entregar(root);
  await auditar(root);
  const [closedId] = [...(await archivedUnitLocations(root)).keys()];
  assert.equal(closedId, UNIT, "la unit del ciclo queda cerrada y archivada");
  await addAuthorizedWorkItem({ project: root, id: "OPEN-001", goal: "Seguir con el trabajo abierto del proyecto", readSet: ["src/**"], writeSet: ["src/abierto.js"], placed: true, acceptance: ["Queda"], tests: ["npm test"] });
  const key = UNIT.replace("/", "--");
  const cited = await old(runtime, `evidence/${key}-nota/prueba.log`);
  await mkdir(join(root, ".Nilo", "exploration"), { recursive: true });
  await writeFile(join(root, ".Nilo", "exploration", "informe.md"), `Lo prueba \`.Nilo/runtime/evidence/${key}-nota/prueba.log\`.`);
  const gone = [await old(runtime, `evidence/${key}/captura.png`), await old(runtime, `visual-evidence/${key}/a/captura.png`), await old(runtime, `execution/runs/uno.json`, JSON.stringify({ work_item_id: UNIT })), await old(runtime, "context/session-vieja.json")];
  const stays = [cited, await old(runtime, "evidence/OPEN-001/captura.png"), await old(runtime, "planning/OPEN-001-response-1.json"), await old(runtime, "execution/runs/dos.json", JSON.stringify({ work_item_id: "OPEN-001" })), await old(runtime, "code-runs/otra.json", "{}")];
  const named = [await old(runtime, "legacy-16/queue.json"), await old(runtime, "u007.png")];
  await old(runtime, "external/ext-viejo-abc123/run.json", JSON.stringify({ run_id: "ext-viejo-abc123", status: "COMPLETED", work_item_id: UNIT }));
  const produced = await old(runtime, "external/ext-viejo-abc123/out/informe.md");
  await old(runtime, "external/ext-viejo-abc123.archived", "");
  const live = await old(runtime, "external/ext-vivo-abc123/out/informe.md");
  await old(runtime, "external/ext-vivo-abc123/run.json", JSON.stringify({ run_id: "ext-vivo-abc123", status: "COMPLETED", work_item_id: UNIT }));

  // La unit se cerró hoy: lo suyo aún no ha vencido.
  assert.equal((await cleanRuntime({ project: root })).areas.find((area) => area.name === "visual-evidence").removes, undefined);

  const now = Date.now() + (RETENTION_DAYS + 1) * DAY;
  // La primera limpieza es siempre del propietario.
  assert.equal(await cleanExpired(root, { now }), null);
  const before = await snapshot(root);
  const shown = await cleanRuntime({ project: root, now });
  assert.deepEqual(await snapshot(root), before);
  assert.equal(shown.applied, false);
  assert.deepEqual(shown.only_if_named.map((entry) => entry.name).sort(), ["legacy-16", "u007.png"]);
  assert.match(shown.to_delete_named, /--delete (legacy-16,u007\.png|u007\.png,legacy-16)$/);

  const done = await cleanRuntime({ project: root, now, apply: true });
  assert.equal(done.failed, undefined);
  assert.equal(done.freed_bytes, shown.would_free_bytes);
  for (const path of [...gone, produced]) assert.equal(await exists(path), false, path);
  for (const path of [...stays, ...named, live]) assert.equal(await exists(path), true, path);
  assert.ok((await readJson(join(runtime, "external", "ext-viejo-abc123", "run.json"))).contents_removed_at);
  assert.equal((await cleanRuntime({ project: root, now })).areas.find((area) => area.name === "external").removes, undefined, "lo ya vaciado no se repite");

  await assert.rejects(cleanRuntime({ project: root, now, apply: true, names: ["code-runs"] }), /RUNTIME-CLEAN-NAME/);
  await cleanRuntime({ project: root, now, apply: true, names: ["legacy-16", "u007.png"] });
  for (const path of named) assert.equal(await exists(path), false, path);
  for (const path of stays) assert.equal(await exists(path), true, path);

  // Desde ahí limpia sola, como mucho una vez al día, y nunca lo que no es de una unit cerrada ni se rehace.
  const again = await old(runtime, `evidence/${key}/otra.png`); const unknown = await old(runtime, "evidence/suelta/otra.png");
  assert.equal(await cleanExpired(root, { now: now + DAY / 2 }), null);
  assert.equal((await cleanExpired(root, { now: now + 2 * DAY })).removed, 1);
  assert.equal(await exists(again), false);
  assert.equal(await exists(unknown), true);
});

test("lo que fijó un hallazgo no se toca y finding:verify sigue pasando", async (t) => {
  const { root, runtime } = await project(t);
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Corregir el comportamiento observado", readSet: ["src/**"], writeSet: ["src/x.js"], placed: true, acceptance: ["Queda"], tests: ["npm test"] });
  await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer" });
  const evidence = await old(runtime, "evidence/suelta/salida.log");
  await createFinding({ project: root, id: "WORK-001", findingId: "UNR-001", classification: "UNRELATED-EVIDENCE", summary: "Un fallo ajeno a este trabajo visto de paso",
    causality: "Aparece igual sin el cambio de esta unit", paths: ["src/otro.js"], evidence: [".Nilo/runtime/evidence/suelta/salida.log"] });
  // Lo fijado antes de 5.20.1 no tiene copia.
  await rm(harnessPaths(root).findingEvidence, { recursive: true, force: true });
  const now = Date.now() + 2 * RETENTION_DAYS * DAY;
  await cleanRuntime({ project: root, now, apply: true });
  assert.equal(await exists(evidence), true);
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);
});

test("de tres copias de actualización queda la última, que sigue permitiendo volver atrás", async (t) => {
  const { root, runtime } = await project(t);
  const guide = join(root, ".Nilo", "guides", "deploy.md");
  const copies = [];
  for (const text of ["uno", "dos", "tres"]) { await writeFile(guide, text); copies.push((await applyUpgrade({ project: root, apply: true })).backup); }
  assert.equal(new Set(copies).size, 3);
  for (const path of copies) assert.equal(await exists(path), true, "sin haber limpiado nunca, actualizar no borra ninguna");
  await cleanRuntime({ project: root, apply: true });
  assert.deepEqual(await Promise.all(copies.map(exists)), [false, false, true]);
  assert.equal((await rollbackUpgrade({ project: root, backup: copies[2], apply: true })).applied, true);
  assert.equal(await readFile(guide, "utf8"), "tres");
  // Con el permiso de la primera vez, actualizar deja sólo la suya.
  const next = await applyUpgrade({ project: root, apply: true });
  assert.equal(next.cleaned.removed, 1);
  assert.equal(await exists(next.backup), true);
  assert.equal((await readdir(join(runtime, "upgrades"))).length, 1);
});

test("el consumo se lee igual tras limpiar y los tiempos antiguos quedan resumidos una sola vez", async (t) => {
  const { root } = await project(t);
  for (const turns of [1, 2, 3]) await recordUsage(root, { source: "session", provider: "claude", session_id: "s1", tokens: { input: turns * 10 }, turns });
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "a1", tokens: { input: 5 } });
  const read = await readUsage(root);
  // Un solo instante: con dos lecturas del reloj, una etapa duraba a veces un milisegundo más.
  const now = Date.now();
  const at = (days, ms = 0) => new Date(now - days * DAY + ms).toISOString();
  await recordStages(root, [{ id: "v1", kind: "coordination", source: "next", stage: "turno", bytes: 100, started_at: at(200), ended_at: at(200, 1000) },
    { id: "v2", kind: "coordination", source: "next", stage: "turno", bytes: 300, started_at: at(200), ended_at: at(200, 3000) },
    { id: "n1", kind: "coordination", source: "next", stage: "turno", bytes: 50, started_at: at(1), ended_at: at(1, 500) }]);
  await cleanRuntime({ project: root, apply: true });
  assert.deepEqual(await readUsage(root), read);
  assert.equal((await readFile(usageLedgerPath(root), "utf8")).trim().split("\n").length, 2);
  assert.deepEqual((await readStages(root)).filter((stage) => stage.source === "next").map((stage) => stage.id), ["n1"]);
  const [row] = (await readStageSummary(root)).stages.filter((entry) => entry.source === "next");
  assert.deepEqual([row.count, row.duration_ms, row.bytes], [2, 4000, 400]);
  // Un corte entre los dos ficheros deja el detalle: repetirlo no lo cuenta otra vez.
  await recordStages(root, [{ id: "v1", kind: "coordination", source: "next", stage: "turno", bytes: 100, started_at: at(200), ended_at: at(200, 1000) }]);
  await cleanRuntime({ project: root, apply: true });
  assert.equal((await readStageSummary(root)).stages.find((entry) => entry.source === "next").count, 2);
  assert.match((await flowMetrics({ project: root })).notes[0], /stages-by-month\.json/);
  assert.equal((await flowMetrics({ project: root, since: at(10) })).notes, undefined);
});
