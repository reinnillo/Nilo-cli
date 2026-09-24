import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem } from "#work/work-items";
import { generateCurrent } from "#work/handoff";
import { approveKnowledge, auditProviderMemory, buildKnowledgeContext, discoverKnowledge, importKnowledge, initializeKnowledge, knowledgeDoctor, proposeKnowledge, purgeImportedMemory, reconcileKnowledge, searchKnowledge, surveyEcosystem, syncClaudeAdapter } from "#knowledge/knowledge";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("instalación standalone crea memoria Harness y adapters sin memoria privada", async (t) => {
  const data = await fixture("harness-standalone-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone" }));
  const config = JSON.parse(await readFile(join(data.root, ".Nilo", "knowledge", "config.json"), "utf8"));
  assert.equal(config.mode, "standalone");
  assert.equal(config.memory_policy, "harness-only");
  assert.equal(await readFile(join(data.root, "AGENTS.md"), "utf8"), await readFile(join(data.root, "CLAUDE.md"), "utf8"));
  assert.equal((await buildKnowledgeContext({ project: data.root })).active, 0);
});

test("sólo existen los modos standalone y ecosystem", async (t) => {
  const data = await fixture("harness-modes-"); t.after(data.cleanup);
  await assert.rejects(initializeKnowledge({ project: data.root, mode: "member" }), /standalone o ecosystem/);
});

test("ecosystem descubre _governance desde cualquier proyecto descendiente", async (t) => {
  const data = await fixture("harness-ecosystem-"); t.after(data.cleanup);
  const project = join(data.root, "service-a"); await mkdir(project);
  const result = await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "fixture-suite", governanceRoot: "_governance" });
  assert.equal(result.governance_root, join(data.root, "_governance"));
  const discovery = await discoverKnowledge(project);
  assert.equal(discovery.config.mode, "ecosystem");
  assert.equal(discovery.authority, join(data.root, "_governance"));
});

test("importación conserva hashes como referencia no confiable y purga sólo tras verificar", async (t) => {
  const data = await fixture("harness-import-"); t.after(data.cleanup);
  const project = join(data.root, "service"); const memory = join(data.root, "provider", "memory");
  await mkdir(project, { recursive: true }); await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "architecture.md"), "regla única de arquitectura transversal\n");
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  await assert.rejects(importKnowledge({ project, source: memory, label: "unsafe", scope: "ECOSYSTEM", activate: true }), /ya no activa contenido/);
  const imported = await importKnowledge({ project, source: memory, label: "claude-shared", scope: "ECOSYSTEM" });
  assert.equal(imported.files, 1);
  assert.equal((await searchKnowledge({ project, query: "arquitectura transversal" })).matches.length, 1);
  const context = await buildKnowledgeContext({ project });
  assert.equal(context.active, 0);
  assert.doesNotMatch(await readFile(context.path, "utf8"), /regla única de arquitectura/);
  assert.equal((await knowledgeDoctor({ project })).ok, true);
  const purged = await purgeImportedMemory({ project, source: memory, label: "claude-shared", apply: true });
  assert.equal(purged.files, 1);
  await assert.rejects(access(memory));
  assert.match(await readFile(join(data.root, "_governance", ".Nilo", "knowledge", "imports", "claude-shared", "raw", "architecture.md"), "utf8"), /regla única/);
});

test("purga se niega si la fuente cambió después de importar", async (t) => {
  const data = await fixture("harness-tamper-"); t.after(data.cleanup);
  const memory = join(data.root, "source-memory"); await mkdir(memory); await writeFile(join(memory, "fact.md"), "uno\n");
  await initializeKnowledge({ project: data.root, mode: "standalone" });
  await importKnowledge({ project: data.root, source: memory, label: "legacy", scope: "PROJECT" });
  await writeFile(join(memory, "fact.md"), "dos\n");
  await assert.rejects(purgeImportedMemory({ project: data.root, source: memory, label: "legacy", apply: true }), /source cambió/);
});

test("audit detecta memoria externa y agents:sync genera adapter mínimo", async (t) => {
  const data = await fixture("harness-audit-"); t.after(data.cleanup);
  const memory = join(data.root, "memory"); await mkdir(memory); await writeFile(join(memory, "x.md"), "x");
  assert.equal((await auditProviderMemory({ sources: [memory] })).ok, false);
  await initializeKnowledge({ project: data.root, mode: "standalone" });
  const adapter = await syncClaudeAdapter({ project: data.root });
  const content = await readFile(adapter.path, "utf8");
  assert.match(content, /única memoria persistente autorizada/);
  assert.match(content, /HARNESS-READY/);
  assert.match(content, /Antes de declarar terminado/);
});

test("adapter global usa el proyecto actual y nunca queda ligado al proyecto de generación", async (t) => {
  const data = await fixture("harness-global-adapter-"); t.after(data.cleanup);
  await initializeKnowledge({ project: data.root, mode: "standalone" });
  const target = join(data.root, "global", "CLAUDE.md");
  const adapter = await syncClaudeAdapter({ project: data.root, target, dynamic: true });
  const content = await readFile(target, "utf8");
  assert.equal(adapter.adapter, "global-dynamic-claude");
  assert.equal(adapter.provider, "claude");
  assert.match(content, /Contrato global de Claude/);
  assert.match(content, /\$PROJECT_ROOT/);
  assert.match(content, /knowledge:doctor/);
  assert.match(content, /scope ECOSYSTEM/);
  assert.doesNotMatch(content, new RegExp(data.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("adapter global de Codex impone el mismo contrato operativo", async (t) => {
  const data = await fixture("harness-global-codex-"); t.after(data.cleanup);
  await initializeKnowledge({ project: data.root, mode: "standalone" });
  const target = join(data.root, "global", "AGENTS.md");
  const adapter = await syncClaudeAdapter({ project: data.root, target, dynamic: true });
  const content = await readFile(target, "utf8");
  assert.equal(adapter.adapter, "global-dynamic-codex");
  assert.equal(adapter.provider, "codex");
  assert.match(content, /Contrato global de Codex/);
  assert.match(content, /HARNESS-READY/);
  assert.match(content, /No pospongas el Harness hasta el final/);
  assert.match(content, /--without-subagents` sólo si el runtime no expone `spawn_agent`/);
  assert.doesNotMatch(content, /--supports-subagents/, "codex declara subagentes por defecto");
});

test("conocimiento PROJECT queda local y requiere aprobación explícita", async (t) => {
  const data = await fixture("harness-proposal-"); t.after(data.cleanup);
  const project = join(data.root, "API"); const draft = join(data.root, "draft.md");
  await mkdir(project); await writeFile(draft, '<!-- HARNESS-CONTRACT\n{"scope":"PROJECT","inherits":["ECOSYSTEM"],"claims":{}}\n-->\nContrato de API compartido\n');
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  const proposal = await proposeKnowledge({ project, source: draft, scope: "PROJECT", kind: "API", title: "Contrato local" });
  await assert.rejects(approveKnowledge({ project, proposal: proposal.path }), /--apply/);
  const approved = await approveKnowledge({ project, proposal: proposal.path, apply: true });
  assert.match(approved.published, /API[\\/].Nilo[\\/]knowledge[\\/]published/);
  assert.equal((await searchKnowledge({ project, query: "Contrato API" })).matches.length, 1);
  const sibling = join(data.root, "service-a"); await mkdir(sibling);
  assert.equal((await searchKnowledge({ project: sibling, query: "Contrato API" })).matches.length, 0);
});

test("ecosystem init ejecuta survey seguro y clasifica permisos sin copiar contenido", async (t) => {
  const data = await fixture("harness-survey-"); t.after(data.cleanup);
  const migration = join(data.root, "auth-service", "db", "migrations", "001_permissions.sql");
  await mkdir(join(data.root, "auth-service", "db", "migrations"), { recursive: true });
  await mkdir(join(data.root, ".secrets-quarantine"), { recursive: true });
  await mkdir(join(data.root, ".claude", "memory"), { recursive: true });
  await writeFile(migration, "INSERT INTO auth.permissions(name) VALUES ('hr.people.read');\n");
  await writeFile(join(data.root, ".env"), "SECRET_TOKEN=do-not-index\n");
  await writeFile(join(data.root, ".secrets-quarantine", "permissions-plan.md"), "auth permissions production\n");
  await writeFile(join(data.root, ".claude", "memory", "permissions.md"), "auth permissions provider memory\n");
  const initialized = await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  assert.ok(initialized.survey.candidates >= 1);
  const survey = JSON.parse(await readFile(initialized.survey.path, "utf8"));
  const candidate = survey.candidates.find((item) => item.path.endsWith("001_permissions.sql"));
  assert.ok(candidate.categories.includes("identity_permissions"));
  assert.equal(survey.candidates.some((item) => item.path === ".env"), false);
  assert.equal(survey.candidates.some((item) => item.path.includes(".secrets-quarantine")), false);
  assert.equal(survey.candidates.some((item) => item.path.includes(".claude/")), false);
  assert.equal(Object.hasOwn(candidate, "content"), false);
});

test("contexto de unit recupera referencias y evidencia global relevante automáticamente", async (t) => {
  const data = await fixture("harness-retrieval-"); t.after(data.cleanup);
  const project = join(data.root, "service-a");
  const migrationDir = join(data.root, "auth-service", "db", "migrations");
  const source = join(data.root, "legacy-permissions.md");
  const genericSource = join(data.root, "large-general-history.md");
  await mkdir(project, { recursive: true }); await mkdir(migrationDir, { recursive: true });
  await writeFile(join(migrationDir, "010_roles_permissions.sql"), "INSERT INTO auth.role_permissions SELECT role_id, permission_id;\n");
  await writeFile(source, "Los permisos se crean en auth-service y se asignan a roles mediante role_permissions.\n");
  await writeFile(genericSource, "service frontend backend permisos usuarios autorización roles auth-service pruebas migración.\n".repeat(40));
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project, name: "Service A", mode: "ecosystem", docsProfile: "minimal" }));
  await importKnowledge({ project, source, label: "legacy-permissions", scope: "ECOSYSTEM" });
  await importKnowledge({ project, source: genericSource, label: "large-general-history", scope: "ECOSYSTEM" });
  // La unit se crea con la API real, no escribiendo su fichero a mano: esta
  // prueba la fabricaba en `.Nilo/queue/<ID>.json`, la ruta que 2.2.0
  // elimino, y por eso seguia verde mientras `context:build` fallaba en
  // cualquier proyecto de verdad.
  await addAuthorizedWorkItem({ project, id: "SERVICE-PERMISSION", goal: "Agregar un permiso de dominio y asignarlo a un role específico",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El permiso queda asignado"], tests: ["npm test"] });
  await generateCurrent(project);
  const context = await buildKnowledgeContext({ project });
  const text = await readFile(context.path, "utf8");
  assert.ok(context.retrieved_references >= 1);
  assert.equal(context.lock.retrieved_references[0], "legacy-permissions:legacy-permissions.md");
  assert.ok(context.evidence_candidates >= 1);
  assert.match(text, /auth-service\/db\/migrations\/010_roles_permissions\.sql/);
  assert.doesNotMatch(text, /Los permisos se crean en auth-service/);
  assert.match(text, /El contenido no se incorporó al contexto/);
  assert.match(text, /SHA-256/);
});

test("doctor y reconcile detectan documentos sombra fuera de .Nilo", async (t) => {
  const data = await fixture("harness-conflicts-"); t.after(data.cleanup);
  const project = join(data.root, "service-a"); await mkdir(project);
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project, name: "Service A", mode: "ecosystem", docsProfile: "minimal" }));
  await mkdir(join(project, "docs")); await writeFile(join(project, "docs", "PERMISSIONS.md"), "segunda autoridad\n");
  const doctor = await knowledgeDoctor({ project });
  assert.equal(doctor.ok, false);
  assert.ok(doctor.errors.some((error) => error.includes("docs/PERMISSIONS.md")));
  const reconciliation = await reconcileKnowledge({ project });
  assert.equal(reconciliation.ok, false);
  assert.ok(reconciliation.projects.some((item) => item.shadows.includes("docs/PERMISSIONS.md")));
});

test("aprobación contractual exige herencia y rechaza contradicción global", async (t) => {
  const data = await fixture("harness-contract-conflict-"); t.after(data.cleanup);
  const project = join(data.root, "service-a"); await mkdir(project);
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  const globalDraft = join(data.root, "global.md");
  await writeFile(globalDraft, '<!-- HARNESS-CONTRACT\n{"scope":"ECOSYSTEM","inherits":[],"claims":{"identity_permissions.authority":"auth-service"}}\n-->\nGlobal\n');
  const globalProposal = await proposeKnowledge({ project, source: globalDraft, scope: "ECOSYSTEM", kind: "GOVERNANCE", title: "Global auth" });
  await approveKnowledge({ project, proposal: globalProposal.path, apply: true });
  const localDraft = join(data.root, "local.md");
  await writeFile(localDraft, '<!-- HARNESS-CONTRACT\n{"scope":"PROJECT","inherits":["ECOSYSTEM"],"claims":{"identity_permissions.authority":"domain-service"}}\n-->\nLocal\n');
  const localProposal = await proposeKnowledge({ project, source: localDraft, scope: "PROJECT", kind: "PERMISSIONS", title: "Local auth" });
  await assert.rejects(approveKnowledge({ project, proposal: localProposal.path, apply: true }), /contradice autoridad ECOSYSTEM/);
});

test("context:build resuelve la unit activa donde vive desde 2.2.0", async (t) => {
  const data = await fixture("harness-context-unit-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Contexto" }));
  // Reportado desde produccion: `currentWorkItem` seguia construyendo la ruta
  // plana `.Nilo/queue/<ID>.json` que 2.2.0 elimino, asi que `context:build`
  // abortaba con "unit de contexto inexistente" en cuanto habia una unit activa.
  // La suite no lo veia porque su unica llamada corria sobre un proyecto vacio,
  // donde `currentWorkItem` devuelve null antes de tocar ninguna ruta.
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-CONTEXTO", goal: "Unit activa durante el preflight",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  await generateCurrent(data.root);

  const context = await buildKnowledgeContext({ project: data.root, workItemId: "UNIT-CONTEXTO" });
  assert.ok(context.path.endsWith("CONTEXT.md"), context.path);

  // Y sigue resolviendola tras moverla de iniciativa: la identidad es el campo
  // `id` de dentro del fichero, no su ruta.
  const { path } = await getWorkItem(data.root, "UNIT-CONTEXTO");
  const moved = join(data.root, ".Nilo", "work", "queue", "PLATAFORMA", "units");
  await mkdir(moved, { recursive: true });
  await writeFile(join(moved, "otro-nombre.json"), await readFile(path, "utf8"));
  await rm(path);
  assert.ok((await buildKnowledgeContext({ project: data.root, workItemId: "UNIT-CONTEXTO" })).path);

  // Una unit que no existe sigue siendo un error, no un contexto vacio.
  await assert.rejects(() => buildKnowledgeContext({ project: data.root, workItemId: "UNIT-FANTASMA" }),
    /unit de contexto inexistente/);
});
