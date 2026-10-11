import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { buildKnowledgeContext, initializeKnowledge } from "#knowledge/knowledge";
import { initializeStorage, listStorage, processSignals, storageDoctor, submitSignal, updateStorageRecord, upgradeStorage, watchSignals } from "#runtime/storage";
import { verifyBackup } from "#install/migrations";
import { validateProject } from "#validation/validate";
import { VERSION } from "#core/version";

async function fixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("storage standalone recibe, investiga en lectura y aparece en el contexto", async (t) => {
  const data = await fixture("harness-storage-standalone-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  await writeFile(join(data.root, "permissions-service.mjs"), "export function permissions() { return false; }\n");
  const queued = await submitSignal({ project: data.root, type: "error", severity: "L3", summary: "permissions service rechaza acceso", sourceKind: "human" });
  assert.equal(queued.queued, true);
  const run = await processSignals({ project: data.root });
  assert.equal(run.local.processed.length, 1);
  assert.equal(run.local.processed[0].investigation, "PRELIMINARY_COMPLETE");
  const records = await listStorage({ project: data.root });
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "NEW");
  const context = await buildKnowledgeContext({ project: data.root });
  assert.equal(context.storage_open, 1);
  assert.match(await readFile(context.path, "utf8"), new RegExp(queued.id));
  assert.equal((await storageDoctor({ project: data.root })).ok, true);
});

test("storage deduplica señales normalizadas y no crea deuda ni units", async (t) => {
  const data = await fixture("harness-storage-dedupe-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  await submitSignal({ project: data.root, type: "log", summary: "Timeout 123 en worker", sourceKind: "file", sourceReference: "app.log" });
  await processSignals({ project: data.root });
  await submitSignal({ project: data.root, type: "log", summary: "Timeout 999 en worker", sourceKind: "file", sourceReference: "app.log" });
  const second = await processSignals({ project: data.root });
  assert.equal(second.local.duplicates.length, 1);
  const records = await listStorage({ project: data.root });
  assert.equal(records.length, 1);
  const record = JSON.parse(await readFile(records[0].absolute_path, "utf8"));
  assert.equal(record.occurrences, 2);
  await assert.rejects(access(join(data.root, ".Nilo", "queue", `${record.id}.json`)));
});

test("ecosystem mantiene storage global y de proyecto con pertenencia única", async (t) => {
  const data = await fixture("harness-storage-ecosystem-"); t.after(data.cleanup);
  const project = join(data.root, "service-a"); await mkdir(project);
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "fixture-suite", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project, name: "Service A", mode: "ecosystem", docsProfile: "minimal" }));
  const initialized = await initializeStorage({ project });
  assert.match(initialized.ecosystem, /_governance/);
  await submitSignal({ project, scope: "ECOSYSTEM", type: "finding", severity: "L4", summary: "Permisos compartidos inconsistentes" });
  await processSignals({ project });
  const records = await listStorage({ project });
  assert.equal(records.length, 1);
  assert.equal(records[0].scope, "ECOSYSTEM");
  assert.match(records[0].absolute_path, /_governance/);
});

test("un solo watcher ecosystem procesa proyectos hermanos", async (t) => {
  const data = await fixture("harness-storage-siblings-"); t.after(data.cleanup);
  const serviceA = join(data.root, "service-a"); const serviceB = join(data.root, "service-b");
  await mkdir(serviceA); await mkdir(serviceB);
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "fixture-suite", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project: serviceA, name: "Service A", mode: "ecosystem", docsProfile: "minimal" }));
  await applyInstallPlan(await buildInstallPlan({ project: serviceB, name: "Service B", mode: "ecosystem", docsProfile: "minimal" }));
  await submitSignal({ project: serviceB, type: "error", summary: "service health check timeout" });
  const run = await processSignals({ project: serviceA });
  const sibling = run.projects.find((entry) => entry.project === serviceB);
  assert.equal(sibling.processed.length, 1);
  assert.equal((await listStorage({ project: serviceB, includeEcosystem: false })).length, 1);
});

// #86: un proyecto no es una hoja; la raíz que es proyecto y un servicio anidado no esconden bandejas.
test("el watcher ecosystem procesa la bandeja de un servicio anidado bajo una raíz que es proyecto", async (t) => {
  const data = await fixture("harness-storage-nested-"); t.after(data.cleanup);
  const child = join(data.root, "rrhh"); const grandchild = join(child, "nomina");
  await mkdir(grandchild, { recursive: true });
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "fixture-suite", governanceRoot: "_governance" });
  for (const [project, name] of [[data.root, "Raiz"], [child, "RRHH"], [grandchild, "Nomina"]]) {
    await applyInstallPlan(await buildInstallPlan({ project, name, mode: "ecosystem", docsProfile: "minimal" }));
  }
  await submitSignal({ project: grandchild, type: "error", summary: "nomina health check timeout" });
  const run = await processSignals({ project: data.root });
  assert.equal(run.projects.find((entry) => entry.project === grandchild)?.processed.length, 1);
  assert.equal((await listStorage({ project: grandchild, includeEcosystem: false })).length, 1);
});

test("entradas inválidas quedan en quarantine y secretos se enmascaran", async (t) => {
  const data = await fixture("harness-storage-security-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  const evidence = join(data.root, "safe-log.txt");
  await writeFile(evidence, "token=super-secret-value\nfalló conexión\n");
  const queued = await submitSignal({ project: data.root, type: "incident", summary: "token=visible fallo", evidence: [evidence] });
  await writeFile(join(data.root, ".Nilo", "storage", "inbox", "invalid.json"), "{not-json");
  const run = await processSignals({ project: data.root });
  assert.equal(run.local.quarantined.length, 1);
  const record = JSON.parse(await readFile((await listStorage({ project: data.root }))[0].absolute_path, "utf8"));
  assert.doesNotMatch(record.summary, /visible/);
  const evidenceText = await readFile(join(data.root, ".Nilo", "storage", record.evidence[0].path), "utf8");
  assert.doesNotMatch(evidenceText, /super-secret-value/);
  assert.equal(record.id, queued.id);
});

test("watcher programado activa el procesamiento en el siguiente intervalo", async (t) => {
  const data = await fixture("harness-storage-watch-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  const observations = [];
  const watched = await watchSignals({
    project: data.root,
    intervalSeconds: 1,
    maxRuns: 2,
    onRun: async (result, run) => {
      observations.push(result.local.processed.length);
      if (run === 1) await submitSignal({ project: data.root, type: "observation", summary: "watcher programado encontró una anomalía" });
    },
  });
  assert.equal(watched.runs, 2);
  assert.deepEqual(observations, [0, 1]);
  assert.equal((await listStorage({ project: data.root })).length, 1);
});

test("upgrade 2.0 migra 1.6 con preview, backup verificable, manifest e idempotencia", async (t) => {
  const data = await fixture("harness-storage-upgrade-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Legacy", mode: "standalone", docsProfile: "minimal" }));
  const configPath = join(data.root, ".Nilo", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  legacy.schema_version = "1.6.0";
  delete legacy.paths.storage;
  delete legacy.signal_storage;
  await writeFile(configPath, JSON.stringify(legacy, null, 2));
  const preview = await upgradeStorage({ project: data.root });
  assert.equal(preview.applied, false);
  assert.equal(preview.from, "1.6.0");
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/config.json" && entry.action === "update"));
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "1.6.0");
  const upgraded = await upgradeStorage({ project: data.root, apply: true });
  assert.equal(upgraded.applied, true);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.1.0");
  assert.equal((await verifyBackup(upgraded.backup)).ok, true);
  const manifest = JSON.parse(await readFile(join(data.root, ".Nilo", "manifest.json"), "utf8"));
  assert.equal(manifest.product.version, VERSION);
  const second = await upgradeStorage({ project: data.root, apply: true });
  assert.equal(second.idempotent, true);
  assert.equal(second.backup, null);
  assert.equal((await storageDoctor({ project: data.root })).ok, true);
  const validation = await validateProject(data.root);
  assert.equal(validation.ok, true);
  assert.equal(validation.warnings.some((warning) => warning.includes("managed modified: .Nilo/config.json")), false);
});

test("storage aplica backpressure durable por records, queue y bytes", async (t) => {
  const data = await fixture("harness-storage-limits-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Limits", mode: "standalone", docsProfile: "minimal" }));
  for (let index = 0; index < 3; index += 1) await submitSignal({ project: data.root, summary: `señal limitada número ${index}` });
  const first = await processSignals({ project: data.root, limits: { max_records_per_run: 1, max_queue_entries_per_run: 2 } });
  assert.equal(first.truncated, true);
  assert.equal(first.usage.records, 1);
  assert.ok(first.truncation_reasons.some((reason) => /max_records|max_queue/.test(reason)));
  assert.equal(first.backpressure.active, true);
  assert.equal(first.backpressure.pending_queue_entries, 2);
  const bytes = await processSignals({ project: data.root, limits: { max_bytes_per_run: 1 } });
  assert.equal(bytes.truncated, true);
  assert.ok(bytes.truncation_reasons.includes("max_bytes_per_run"));
  assert.equal(bytes.backpressure.pending_queue_entries, 2);
  const drained = await processSignals({ project: data.root });
  assert.equal(drained.local.processed.length + drained.local.duplicates.length, 2);
});

test("storage limita descubrimiento de proyectos, directorios y deadline por run", async (t) => {
  const data = await fixture("harness-storage-discovery-limits-"); t.after(data.cleanup);
  const serviceA = join(data.root, "service-a"); const serviceB = join(data.root, "service-b");
  await mkdir(serviceA); await mkdir(serviceB);
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "limits", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project: serviceA, name: "A", mode: "ecosystem", docsProfile: "minimal" }));
  await applyInstallPlan(await buildInstallPlan({ project: serviceB, name: "B", mode: "ecosystem", docsProfile: "minimal" }));
  const projects = await processSignals({ project: serviceA, limits: { max_projects_per_run: 1 } });
  assert.ok(projects.truncation_reasons.includes("max_projects_per_run"));
  assert.equal(projects.usage.projects, 1);
  const directories = await processSignals({ project: serviceA, limits: { max_directories_per_run: 1 } });
  assert.ok(directories.truncation_reasons.includes("max_directories_per_run"));
  const deadline = await processSignals({ project: serviceA, limits: { deadline_ms: 1 } });
  assert.equal(deadline.truncated, true);
  assert.ok(deadline.truncation_reasons.includes("deadline_ms"));
});

test("lifecycle resuelve una señal sin eliminar su evidencia", async (t) => {
  const data = await fixture("harness-storage-lifecycle-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  const signal = await submitSignal({ project: data.root, summary: "smoke test lifecycle" });
  await processSignals({ project: data.root });
  const updated = await updateStorageRecord({ project: data.root, id: signal.id, status: "RESOLVED", reason: "prueba sintética completada" });
  assert.equal(updated.previous_status, "NEW");
  assert.equal((await listStorage({ project: data.root, status: "RESOLVED" })).length, 1);
  assert.equal((await storageContextForTest(data.root)).open, 0);
});

async function storageContextForTest(project) {
  const { storageContext } = await import("#runtime/storage");
  return storageContext({ project });
}
