import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { initializeKnowledge } from "#knowledge/knowledge";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "#install/migrations";
import { sha256 } from "#core/json";
import { addWorkItem, getWorkItem, listWorkItems } from "#work/work-items";
import { inspectInitiativesWorkspace, reconcileWorkTree, validateInitiativesWorkspace, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";
import { exists, isDerivedView } from "#core/paths";
import { roleMatrixDoctor } from "#agents/agents";
import { createFinding, verifyFindings } from "#governance/findings";
import { addAuthorizedWorkItem, withoutJournal, writeAuthorizedWorkPlan } from "./support/planning.mjs";

async function installed(prefix, mode = "standalone") {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  const root = mode === "ecosystem" ? join(parent, "service") : parent;
  if (mode === "ecosystem") {
    await mkdir(root);
    await initializeKnowledge({ project: parent, mode: "ecosystem", ecosystemId: "fixture", governanceRoot: "_governance" });
  }
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Migration Fixture", mode, docsProfile: "minimal" }));
  return { parent, root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

for (const version of ["1.5.0", "1.6.0", "1.7.0"]) {
  test(`migración ${version} tiene preview puro, backup verificable, rollback e idempotencia`, async (t) => {
    const data = await installed(`harness-migration-${version.replaceAll(".", "-")}-`); t.after(data.cleanup);
    const configPath = join(data.root, ".Nilo", "config.json");
    const legacy = JSON.parse(await readFile(configPath, "utf8"));
    legacy.schema_version = version; delete legacy.execution; delete legacy.connectors;
    const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
    await writeFile(configPath, legacyBytes);
    const preview = await applyUpgrade({ project: data.root });
    assert.equal(preview.applied, false);
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
    const applied = await applyUpgrade({ project: data.root, apply: true });
    assert.equal((await verifyBackup(applied.backup)).ok, true);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "3.0.0");
    assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
    const rollbackPreview = await rollbackUpgrade({ project: data.root, backup: applied.backup });
    assert.equal(rollbackPreview.applied, false);
    await rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true });
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
  });
}

test("migración ecosystem reconcilia autoridad y proyecto sin mezclar pertenencia", async (t) => {
  const data = await installed("harness-migration-ecosystem-", "ecosystem"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "1.7.0";
  delete config.execution; delete config.connectors; await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  // El localizador de la autoridad, como lo dejaba knowledge:init antes de 13.0.0 (R6).
  const locatorPath = join(data.parent, "_governance", ".Nilo", "knowledge", "config.json");
  const locator = JSON.parse(await readFile(locatorPath, "utf8"));
  await writeFile(locatorPath, `${JSON.stringify({ ...locator, schema_version: "2.0.0", memory_policy: "harness-only",
    external_provider_memory: "forbidden", catalogs: ["shared/catalog.json", "project/catalog.json"] }, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.mode, "ecosystem");
  assert.ok(preview.actions.some((entry) => entry.label === "authority" && entry.path === ".Nilo/knowledge/config.json" && entry.action === "update"));
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await verifyBackup(applied.backup)).ok, true);
  assert.deepEqual(JSON.parse(await readFile(locatorPath, "utf8")), { ...locator, schema_version: "3.0.0" },
    "la autoridad conserva su localizador, sin la política ni los catálogos del registro de conocimiento");
  assert.equal(await exists(join(data.root, ".Nilo", "knowledge", "project", "catalog.json")), false, "el proyecto no recibe catálogo");
});

test("upgrade instala el schema referenciado por work-item para code_unit", async (t) => {
  const data = await installed("harness-migration-code-unit-schema-"); t.after(data.cleanup);
  const schema = join(data.root, ".Nilo", "schema", "code-unit.schema.json");
  await unlink(schema);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.2";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/schema/code-unit.schema.json" && entry.action === "create"));
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(JSON.parse(await readFile(schema, "utf8")).$id, "urn:nilo:schema:code-unit-1.0.0");
});

test("backup alterado se rechaza antes de restaurar", async (t) => {
  const data = await installed("harness-migration-corrupt-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "1.7.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const backupManifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(backupManifestPath, "utf8"));
  const entry = manifest.entries.find((candidate) => candidate.existed && candidate.relative_path === ".Nilo/config.json");
  await writeFile(join(applied.backup, entry.backup_path), "corrupt\n");
  await assert.rejects(verifyBackup(applied.backup), /backup corrupto/);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true }), /backup corrupto/);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "3.0.0");
});

test("rollback rechaza traversal y target_root ajeno aunque el atacante recalcule el hash", async (t) => {
  const data = await installed("harness-migration-traversal-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const manifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const outside = join(data.parent, "outside"); await mkdir(outside);
  manifest.authority_roots.push(outside);
  manifest.entries[0].target_root = outside;
  manifest.entries[0].relative_path = "../escaped.txt";
  const { manifest_sha256: ignored, ...body } = manifest;
  manifest.manifest_sha256 = sha256(body);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true }), /autoridad|relative_path|sale de la raíz/);
  await assert.rejects(readFile(join(data.parent, "escaped.txt"), "utf8"));
});

test("rollback liga manifest y backupRoot al proyecto invocante", async (t) => {
  const first = await installed("harness-migration-bound-a-"); const second = await installed("harness-migration-bound-b-");
  t.after(first.cleanup); t.after(second.cleanup);
  const configPath = join(first.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: first.root, apply: true });
  await assert.rejects(rollbackUpgrade({ project: second.root, backup: applied.backup }), /fuera del directorio|otro proyecto/);
});

test("rollback rechaza escape físico mediante symlink", async (t) => {
  const data = await installed("harness-migration-symlink-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const outside = await mkdtemp(join(tmpdir(), "harness-rollback-outside-")); t.after(() => rm(outside, { recursive: true, force: true }));
  const link = join(data.root, ".Nilo", "escape-link");
  try { await symlink(outside, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (error.code === "EPERM") { t.skip("host no permite symlink/junction"); return; } throw error; }
  const manifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.entries[0].relative_path = ".Nilo/escape-link/escaped.txt";
  const { manifest_sha256: ignored, ...body } = manifest; manifest.manifest_sha256 = sha256(body);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup }), /symlink|fuera de la raíz/);
});

test("migración añade lifecycle OPEN firmado a findings runtime sin alterar body y es idempotente", async (t) => {
  const data = await installed("harness-migration-findings-"); t.after(data.cleanup);
  const directory = join(data.root, ".Nilo", "runtime", "findings", "WORK-001");
  await mkdir(directory, { recursive: true });
  const body = {
    schema_version: "1.2.0", finding_id: "DIRECT-001", source_work_item_id: "WORK-001",
    classification: "DIRECT-CANDIDATE", summary: "Hallazgo directo histórico sin lifecycle",
    causality: "El candidato histórico produjo una regresión reproducible", paths: ["src/feature.js"],
    evidence: [{ path: "src/feature.js", sha256: "a".repeat(64) }], target_work_item_id: null,
    candidate: { commit_sha: "b".repeat(40), tree_sha: "c".repeat(40) }, candidate_effect: "local",
    actor_role: "auditor", created_at: "2026-08-31T00:00:00.000Z",
  };
  const legacy = { body, body_sha256: sha256(body) };
  const findingPath = join(directory, "DIRECT-001.json");
  await writeFile(findingPath, `${JSON.stringify(legacy, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.applied, false);
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/runtime/findings/WORK-001/DIRECT-001.json" && entry.action === "update"));
  assert.deepEqual(JSON.parse(await readFile(findingPath, "utf8")), legacy);
  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(findingPath, "utf8"));
  assert.equal(migrated.body_sha256, legacy.body_sha256);
  assert.deepEqual(migrated.lifecycle, { status: "OPEN", resolution: null });
  assert.equal(migrated.lifecycle_sha256, sha256(migrated.lifecycle));
  const manifest = JSON.parse(await readFile(join(data.root, ".Nilo", "manifest.json"), "utf8"));
  assert.equal(manifest.managed.some((entry) => entry.path.startsWith(".Nilo/runtime/findings/")), false);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
});

test("upgrade mueve las units al arbol y elimina el queue legacy", async (t) => {
  const data = await installed("harness-migration-initiatives-"); t.after(data.cleanup);
  // Estado 2.1.x: la unit vivia en .Nilo/queue/<ID>.json.
  const legacy = join(data.root, ".Nilo", "queue");
  await mkdir(legacy, { recursive: true });
  const item = (id, extra = {}) => ({ $schema: "../schema/work-item.schema.json", schema_version: "1.3.0", id,
    goal: `Objetivo verificable de ${id}`, status: "READY", risk: "low", read_set: ["src/**"], write_set: ["src/**"],
    acceptance: ["Conserva contenido"], tests: ["node --test"], relations: [], depends_on: [], assigned_role: null,
    security: null, human_gate: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", ...extra });
  await writeFile(join(legacy, "UNIT-MIGRATE-ONE.json"), `${JSON.stringify(item("UNIT-MIGRATE-ONE"), null, 2)}
`);
  await writeFile(join(legacy, "UNIT-MIGRATE-TWO.json"), `${JSON.stringify(item("UNIT-MIGRATE-TWO", { depends_on: ["UNIT-MIGRATE-ONE"] }), null, 2)}
`);

  const preview = await applyUpgrade({ project: data.root });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/work/queue/UNASSIGNED/units/unit-migrate-one.json"));
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/queue/UNIT-MIGRATE-ONE.json" && entry.action === "delete"));

  const applied = await applyUpgrade({ project: data.root, apply: true });
  // El queue legacy desaparece de verdad: no basta con vaciarlo.
  await assert.rejects(readFile(join(data.root, ".Nilo", "queue", "UNIT-MIGRATE-ONE.json"), "utf8"), { code: "ENOENT" });
  assert.equal(await exists(join(data.root, ".Nilo", "queue")), false);
  // Y nada se pierde: la unit es ahora el fichero del arbol, en JSON.
  const moved = JSON.parse(await readFile(join(data.root, ".Nilo", "work", "queue", "UNASSIGNED", "units", "unit-migrate-two.json"), "utf8"));
  assert.deepEqual(moved.depends_on, ["UNIT-MIGRATE-ONE"]);
  assert.equal(moved.id, "UNIT-MIGRATE-TWO");
  assert.deepEqual((await listWorkItems(data.root)).map((entry) => entry.id).sort(), ["UNIT-MIGRATE-ONE", "UNIT-MIGRATE-TWO"]);

  const index = JSON.parse(await readFile(join(data.root, ".Nilo", "work", "index.json"), "utf8"));
  assert.deepEqual(Object.keys(index.units).sort(), ["UNIT-MIGRATE-ONE", "UNIT-MIGRATE-TWO"]);
  assert.equal(index.source, ".Nilo/work/queue");
  assert.equal((await verifyBackup(applied.backup)).ok, true);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
  assert.equal((await validateInitiativesWorkspace(data.root)).ok, true);
});

test("la agrupacion en iniciativas sobrevive al movimiento", async (t) => {
  const data = await installed("harness-migration-preserve-curated-index-"); t.after(data.cleanup);
  // La curacion del propietario vivia en el indice; ahora vive en el arbol de
  // directorios, y el movimiento tiene que respetarla.
  const legacy = join(data.root, ".Nilo", "queue");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "UNIT-CURATED.json"), `${JSON.stringify({ $schema: "../schema/work-item.schema.json",
    schema_version: "1.3.0", id: "UNIT-CURATED", goal: "Unit agrupada por el propietario", status: "READY", risk: "low",
    read_set: ["src/**"], write_set: ["src/**"], acceptance: ["ok"], tests: ["node --test"], relations: [], depends_on: [],
    assigned_role: null, security: null, human_gate: null, created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z" }, null, 2)}
`);
  await mkdir(join(data.root, ".Nilo", "work"), { recursive: true });
  await writeFile(join(data.root, ".Nilo", "work", "index.json"),
    `${JSON.stringify({ schema_version: "2.0.0", units: { "UNIT-CURATED": { id: "UNIT-CURATED", initiative_id: "PANEL" } } }, null, 2)}
`);

  await applyUpgrade({ project: data.root, apply: true });
  assert.ok(await exists(join(data.root, ".Nilo", "work", "queue", "PANEL", "units", "unit-curated.json")));
  // `initiative.json` no se autogenera: sin árbol, la unit conserva su directorio
  // pero no recibe jerarquía inventada. El índice la lista como huérfana.
  const index = JSON.parse(await readFile(join(data.root, ".Nilo", "work", "index.json"), "utf8"));
  assert.equal(index.units["UNIT-CURATED"].initiative_id, "PANEL");
  assert.equal(index.units["UNIT-CURATED"].orphan, true);
  assert.deepEqual(index.orphans, ["UNIT-CURATED"]);
  assert.equal(index.initiatives.PANEL, undefined);
  assert.equal((await getWorkItem(data.root, "UNIT-CURATED")).initiative_id, "PANEL");
});

test("upgrade no inventa jerarquía para una unit sin árbol: queda huérfana y el índice detecta una unit alterada", async (t) => {
  const data = await installed("harness-migration-legacy-hierarchy-"); t.after(data.cleanup);
  // La unit se siembra en disco, no con `work:add`: desde 5.0.0 toda unit nace
  // dentro de una initiative con arbol curado, y un arbol curado gana sobre el
  // work-plan legacy. Lo que este test verifica es justo el caso contrario -un
  // proyecto anterior, sin arbol- asi que fabricarlo con el CLI actual probaria
  // otra cosa.
  const legacyUnit = {
    $schema: "../schema/work-item.schema.json", schema_version: "1.3.0", id: "UNIT-LEGACY-HIER", kind: "general",
    goal: "Conservar jerarquía legacy durante el upgrade", status: "READY", risk: "low",
    read_set: ["docs/**"], write_set: ["docs/**"], acceptance: ["Respeta fase"], tests: ["node --test"],
    relations: [], assigned_role: null, depends_on: [], security: null, human_gate: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  const legacyUnits = join(data.root, ".Nilo", "work", "queue", "UNASSIGNED", "units");
  await mkdir(legacyUnits, { recursive: true });
  await writeFile(join(legacyUnits, "unit-legacy-hier.json"), `${JSON.stringify(legacyUnit, null, 2)}
`);
  const legacy = { schema_version: "1.0.0", phases: [{ id: "PHASE-LEGACY", title: "Fase histórica", status: "READY", sessions: [{ id: "SESSION-LEGACY", title: "Sesión histórica", status: "READY", blocks: [{ id: "BLOCK-LEGACY", title: "Bloque histórico", status: "READY", units: [{ id: "NODE-LEGACY", title: "Unit histórica", status: "READY", work_item_id: "UNIT-LEGACY-HIER" }] }] }] }] };
  await writeFile(join(data.root, ".Nilo", "work-plan.json"), `${JSON.stringify(legacy, null, 2)}
`);
  await applyUpgrade({ project: data.root, apply: true });
  const index = JSON.parse(await readFile(join(data.root, ".Nilo", "work", "index.json"), "utf8"));
  // Ni "LEGACY-INITIATIVE" ni nodos de relleno: la unit no está en ningún árbol.
  assert.deepEqual(index.orphans, ["UNIT-LEGACY-HIER"]);
  assert.deepEqual(index.initiatives, {});
  const reconcile = await reconcileWorkTree({ project: data.root });
  assert.equal(reconcile.ok, false);
  assert.match(reconcile.diagnostics.join("\n"), /WORK-UNIT-ORPHAN: UNIT-LEGACY-HIER vive en queue\/UNASSIGNED .*nilo work:update --id UNIT-LEGACY-HIER --from FILE --reason TEXT, con FILE \{"placement":\{"initiative":"SLUG"/);

  // Ya no hay espejo que alterar: lo verificable es que el fichero sea el que
  // escribió el último comando, y eso lo dice el diario (I1, 10.0.0), no el índice.
  const unitPath = join(data.root, ".Nilo", "work", index.units["UNIT-LEGACY-HIER"].path);
  const modified = (await readFile(unitPath, "utf8")).replace('"risk": "low"', '"risk": "high"');
  await writeFile(unitPath, modified);
  await assert.rejects(verifyWorkTree({ project: data.root }), (error) => error.message.startsWith("WORK-STORE-OUT-OF-BAND")
    && error.message.includes(`.Nilo/work/${index.units["UNIT-LEGACY-HIER"].path}`));
  await assert.rejects(validateInitiativesWorkspace(data.root), /índice desactualizado: UNIT-LEGACY-HIER/);
});

test("migrar un config sin agent_runtime ni skills produce uno que validate acepta", async (t) => {
  const data = await installed("harness-migration-defaults-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  // Un 2.0.2 real puede no traer ninguno de los dos bloques.
  legacy.schema_version = "1.7.0";
  delete legacy.agent_runtime; delete legacy.skills; delete legacy.execution; delete legacy.connectors;
  await writeFile(configPath, `${JSON.stringify(legacy, null, 2)}\n`);

  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(migrated.agent_runtime.default_role, "orchestrator");
  assert.equal(migrated.agent_runtime.preflight_acknowledgement, "HARNESS-READY");
  assert.equal("skill_decision_required" in migrated.agent_runtime, false, "13.0.0 retira la decisión de skills");
  assert.equal("skills" in migrated, false);

  const report = await validateProject(data.root);
  const agentErrors = report.errors.filter((entry) => entry.startsWith("agent-"));
  assert.deepEqual(agentErrors, [], report.errors.join("\n"));
});

test("la migración conserva un agent_runtime ya elegido por el proyecto", async (t) => {
  const data = await installed("harness-migration-keep-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  legacy.schema_version = "1.7.0";
  legacy.agent_runtime = { default_role: "orchestrator", preflight_acknowledgement: "HARNESS-READY",
    unavailable_subagents: "DELEGATION-BLOCKED", delegation_for_mutations: "required-when-supported",
    truthful_delegation_receipts: false };
  delete legacy.execution; delete legacy.connectors;
  await writeFile(configPath, `${JSON.stringify(legacy, null, 2)}\n`);

  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(migrated.agent_runtime.truthful_delegation_receipts, false);
  assert.equal("skill_decision_required" in migrated.agent_runtime, false);
});

test("retirar un rol reasigna sus units alli donde viven", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "consumidor"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Consumidor" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Implementar la pantalla de inventario",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La pantalla lista items"], tests: ["npm test"] });
  await applyUpgrade({ project: root, apply: true });

  // Estado 2.1.x: rol retirado en la unit y sus ficheros de rol en disco.
  const location = await getWorkItem(root, "UNIT-UI");
  await writeFile(location.path, `${JSON.stringify({ ...location.item, assigned_role: "frontend-developer" }, null, 2)}
`);
  for (const role of ["frontend-developer", "plan-maintainer"]) {
    await writeFile(join(root, ".Nilo", "prompts", `${role}.md`), `# ${role}
`);
  }

  await withoutJournal(root);
  const preview = await applyUpgrade({ project: root });
  const deletes =preview.actions.filter((entry) => entry.action === "delete").map((entry) => entry.path).sort();
  assert.deepEqual(deletes, [
    ".Nilo/prompts/frontend-developer.md", ".Nilo/prompts/plan-maintainer.md",
  ]);

  await applyUpgrade({ project: root, apply: true });
  // La unit se reescribe donde ya vive: no hay segunda copia que mantener.
  assert.equal((await getWorkItem(root, "UNIT-UI")).item.assigned_role, "developer");
  assert.equal((await validateInitiativesWorkspace(root)).ok, true);
  assert.equal((await roleMatrixDoctor(root)).ok, true);
  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
});

test("si el retiro falla a mitad, el rollback devuelve los ficheros del rol", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-rb-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Rollback" }));
  const prompt = join(root, ".Nilo", "prompts", "frontend-developer.md");
  await writeFile(prompt, "# frontend-developer\n");
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.ok(applied.backup);
  // Lo borrado quedó respaldado: el rollback tiene que poder devolverlo.
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(prompt, "utf8"), "# frontend-developer\n");
});

test("el indice desalineado se informa y el upgrade lo reconstruye", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-drift-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Drift" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A", goal: "Implementar la primera parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  await applyUpgrade({ project: root, apply: true });
  assert.equal((await inspectInitiativesWorkspace(root)).ok, true);

  // Antes de 2.2.0 esto era deriva irreparable entre dos copias del dato. Ahora
  // el indice es una vista: solo puede quedarse atras, y se reconstruye.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-B", goal: "Implementar la segunda parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const drifted = await inspectInitiativesWorkspace(root);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.drift.some((entry) => entry.includes("UNIT-B")), drifted.drift.join("; "));

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.workspace_drift, []);
  assert.equal((await inspectInitiativesWorkspace(root)).ok, true);
});

test("las vistas derivadas dejan de estar gestionadas por el manifest", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-derived-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Derived" }));
  // Estado que dejo 2.1.0: index y snapshot gestionados con su sha256 fijado.
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.managed.push({ path: ".Nilo/work/index.json", sha256: "0".repeat(64), kind: "harness" });
  manifest.managed.push({ path: ".Nilo/work/snapshot.json", sha256: "0".repeat(64), kind: "harness" });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DERIVED", goal: "Una unit cualquiera medible",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });

  await applyUpgrade({ project: root, apply: true });

  // Se regeneran del arbol en cada upgrade: fijar su hash garantizaba un
  // `WARN managed modified` permanente que nadie podia resolver.
  const after = JSON.parse(await readFile(manifestPath, "utf8"));
  const managed = after.managed.map((entry) => entry.path);
  assert.equal(managed.includes(".Nilo/work/index.json"), false);
  assert.equal(managed.includes(".Nilo/work/snapshot.json"), false);
  const report = await validateProject(root);
  assert.deepEqual((report.warnings ?? []).filter((warning) => String(warning).includes("managed modified")), []);
});

test("la migracion actualiza paths.queue a la ubicacion nueva", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-paths-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Paths" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.paths.queue = ".Nilo/queue";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  await applyUpgrade({ project: root, apply: true });

  // Un proyecto migrado no puede quedarse apuntando a un directorio que la
  // propia migracion elimina, mientras una instalacion nueva apunta bien.
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).paths.queue, ".Nilo/work/queue");
});

test("una vista derivada no puede fijarse como evidencia ni bloquear por deriva", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-derived-evidence-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Evidencia" }));
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@example.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-E", goal: "Unit con un finding de evidencia derivada",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  // Fijarla al crear se rechaza: se regenera sola, asi que no prueba nada.
  await assert.rejects(() => createFinding({ project: root, id: "UNIT-E", findingId: "UNIT-E-DERIVED",
    classification: "UNRELATED-EVIDENCE", summary: "Intento de fijar una vista derivada como evidencia",
    evidence: [".Nilo/work/index.json"] }), /DERIVED-VIEW-NOT-EVIDENCE/);
  assert.equal(isDerivedView(".Nilo/work/index.json"), true);
  assert.equal(isDerivedView(".Nilo/work/snapshot.json"), true);
  assert.equal(isDerivedView("src/app.ts"), false);

  // Y una ya fijada por una version anterior deja de bloquear: es el caso real de
  // products/audit, que quedo en FAIL permanente por una evidencia que el propio
  // Harness regenera. Se sigue diciendo, pero como warning.
  const directory = join(root, ".Nilo", "runtime", "findings", "UNIT-E");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "UNIT-E-LEGACY.json"), `${JSON.stringify({ body: {
    schema_version: "1.0.0", finding_id: "UNIT-E-LEGACY", work_item_id: "UNIT-E", classification: "UNRELATED-EVIDENCE",
    summary: "Finding heredado que fijo una vista derivada", causality: "", paths: [],
    evidence: [{ path: ".Nilo/work/index.json", sha256: "0".repeat(64) }], created_at: "2026-01-01T00:00:00.000Z",
  } }, null, 2)}
`);
  const report = await verifyFindings(root, "UNIT-E");
  assert.equal(report.errors.some((entry) => String(entry).includes("index.json")), false, report.errors.join("; "));
  assert.ok(report.warnings.some((entry) => String(entry).includes("no verificable por ser una vista derivada")), report.warnings.join("; "));
});

test("la migracion reapunta .Nilo/queue dentro del alcance de la unit", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-repoint-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Repoint" }));
  const legacy = join(root, ".Nilo", "queue"); await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "UNIT-SCOPE.json"), `${JSON.stringify({ $schema: "../schema/work-item.schema.json",
    schema_version: "1.3.0", id: "UNIT-SCOPE", goal: "Unit que declara el queue en su alcance", status: "READY",
    risk: "low", read_set: [".Nilo/queue/**", "src/**"], write_set: [".Nilo/queue"],
    acceptance: ["ok"], tests: ["npm test"], relations: [], depends_on: [], assigned_role: null, security: null,
    human_gate: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }, null, 2)}\n`);

  await applyUpgrade({ project: root, apply: true });

  // Un alcance declarado que apunta a un directorio inexistente no acota nada.
  const { item } = await getWorkItem(root, "UNIT-SCOPE");
  assert.deepEqual(item.read_set, [".Nilo/work/queue/**", "src/**"]);
  assert.deepEqual(item.write_set, [".Nilo/work/queue"]);
});

test("upgrade lleva units abiertas y cerradas de schema anterior al vigente y normaliza campos faltantes sin tocar los suyos", async (t) => {
  const data = await installed("harness-migration-open-units-"); t.after(data.cleanup);
  // Dos units en 1.0.0, una abierta y otra en DONE: el lector sólo admite el schema vigente.
  const unitsDir = join(data.root, ".Nilo", "work", "queue", "UNASSIGNED", "units");
  await mkdir(unitsDir, { recursive: true });

  const openUnitV1 = {
    $schema: "../schema/work-item.schema.json",
    schema_version: "1.0.0",
    id: "UNIT-OPEN-V1",
    goal: "Una unit abierta en schema 1.0.0",
    status: "READY",
    risk: "low",
    read_set: ["src/**"],
    write_set: ["src/**"],
    acceptance: ["Debe migrar correctamente"],
    tests: ["npm test"],
    assigned_role: "developer",
    security: null,
    human_gate: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  const doneUnitV1 = {
    $schema: "../schema/work-item.schema.json",
    schema_version: "1.0.0",
    id: "UNIT-DONE-V1",
    goal: "Una unit DONE que sólo cambia de schema",
    status: "DONE",
    risk: "medium",
    read_set: ["src/**"],
    write_set: ["src/**"],
    acceptance: ["No debe cambiar"],
    tests: ["npm test"],
    relations: [],
    depends_on: [],
    assigned_role: "auditor",
    security: null,
    human_gate: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };

  const openContent = `${JSON.stringify(openUnitV1, null, 2)}\n`;
  const doneContent = `${JSON.stringify(doneUnitV1, null, 2)}\n`;

  await writeFile(join(unitsDir, "unit-open-v1.json"), openContent);
  await writeFile(join(unitsDir, "unit-done-v1.json"), doneContent);

  // Crear índice que reconozca las units creadas
  const indexPath = join(data.root, ".Nilo", "work", "index.json");
  const index = {
    schema_version: "2.1.0",
    generated: true,
    source: ".Nilo/work/queue",
    snapshot: [
      { id: "UNIT-OPEN-V1", file: "queue/UNASSIGNED/units/unit-open-v1.json", sha256: sha256(openContent) },
      { id: "UNIT-DONE-V1", file: "queue/UNASSIGNED/units/unit-done-v1.json", sha256: sha256(doneContent) },
    ],
    units: {
      "UNIT-OPEN-V1": { id: "UNIT-OPEN-V1", initiative_id: "UNASSIGNED", path: "queue/UNASSIGNED/units/unit-open-v1.json" },
      "UNIT-DONE-V1": { id: "UNIT-DONE-V1", initiative_id: "UNASSIGNED", path: "queue/UNASSIGNED/units/unit-done-v1.json" },
    },
    initiatives: { UNASSIGNED: { id: "UNASSIGNED", phase_ids: [] } },
  };
  await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);

  // Preview: no modifica el árbol
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.applied, false);
  const previewContent = JSON.parse(await readFile(join(unitsDir, "unit-open-v1.json"), "utf8"));
  assert.equal(previewContent.schema_version, "1.0.0");

  // Apply: migra las dos y normaliza los campos que faltan
  await applyUpgrade({ project: data.root, apply: true });

  const migratedOpen = JSON.parse(await readFile(join(unitsDir, "unit-open-v1.json"), "utf8"));
  assert.equal(migratedOpen.schema_version, UNIT_SCHEMA_VERSION);
  assert.deepEqual(migratedOpen.relations, []);
  assert.deepEqual(migratedOpen.depends_on, []);
  assert.deepEqual(migratedOpen.changes, []);
  assert.equal(migratedOpen.created_by, null);
  // Campos protegidos deben ser idénticos
  assert.equal(migratedOpen.acceptance[0], openUnitV1.acceptance[0]);
  assert.deepEqual(migratedOpen.tests, openUnitV1.tests);
  assert.deepEqual(migratedOpen.read_set, openUnitV1.read_set);
  assert.deepEqual(migratedOpen.write_set, openUnitV1.write_set);
  assert.equal(migratedOpen.goal, openUnitV1.goal);
  assert.equal(migratedOpen.risk, openUnitV1.risk);
  assert.equal(migratedOpen.status, openUnitV1.status);

  // La unit DONE conserva todo lo suyo: sólo cambia de schema y gana lo que el schema vigente exige
  const migratedDone = JSON.parse(await readFile(join(unitsDir, "unit-done-v1.json"), "utf8"));
  assert.deepEqual(migratedDone, { ...doneUnitV1, schema_version: UNIT_SCHEMA_VERSION, created_by: null, changes: [] });

  // Idempotencia: segunda pasada sin cambios
  const secondPass = await applyUpgrade({ project: data.root, apply: true });
  assert.equal(secondPass.idempotent, true);

  // Validar que el índice se regeneró correctamente
  assert.equal((await validateInitiativesWorkspace(data.root)).ok, true);
});
