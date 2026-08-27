import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { approveKnowledge, auditProviderMemory, buildKnowledgeContext, discoverKnowledge, importKnowledge, initializeKnowledge, knowledgeDoctor, proposeKnowledge, purgeImportedMemory, searchKnowledge, syncClaudeAdapter } from "../src/knowledge.mjs";

async function fixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("instalación standalone crea memoria Harness y adapters sin memoria privada", async (t) => {
  const data = await fixture("harness-standalone-"); t.after(data.cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: data.root, name: "Solo", mode: "standalone" }));
  const config = JSON.parse(await readFile(join(data.root, ".harness", "knowledge", "config.json"), "utf8"));
  assert.equal(config.mode, "standalone");
  assert.equal(config.memory_policy, "harness-only");
  assert.match(await readFile(join(data.root, "CLAUDE.md"), "utf8"), /No crees, escribas ni mantengas memoria/);
  assert.equal((await buildKnowledgeContext({ project: data.root })).active, 0);
});

test("sólo existen los modos standalone y ecosystem", async (t) => {
  const data = await fixture("harness-modes-"); t.after(data.cleanup);
  await assert.rejects(initializeKnowledge({ project: data.root, mode: "member" }), /standalone o ecosystem/);
});

test("ecosystem descubre _governance desde cualquier proyecto descendiente", async (t) => {
  const data = await fixture("harness-ecosystem-"); t.after(data.cleanup);
  const project = join(data.root, "RRHH"); await mkdir(project);
  const result = await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "itresolve", governanceRoot: "_governance" });
  assert.equal(result.governance_root, join(data.root, "_governance"));
  const discovery = await discoverKnowledge(project);
  assert.equal(discovery.config.mode, "ecosystem");
  assert.equal(discovery.authority, join(data.root, "_governance"));
});

test("importación conserva hashes, permite búsqueda y purga sólo tras verificar", async (t) => {
  const data = await fixture("harness-import-"); t.after(data.cleanup);
  const project = join(data.root, "service"); const memory = join(data.root, "provider", "memory");
  await mkdir(project, { recursive: true }); await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "architecture.md"), "regla única de arquitectura transversal\n");
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  const imported = await importKnowledge({ project, source: memory, label: "claude-shared", scope: "ECOSYSTEM", activate: true });
  assert.equal(imported.files, 1);
  assert.equal((await searchKnowledge({ project, query: "arquitectura transversal" })).matches.length, 1);
  const context = await buildKnowledgeContext({ project });
  assert.equal(context.active, 1);
  assert.match(await readFile(context.path, "utf8"), /regla única/);
  assert.equal((await knowledgeDoctor({ project })).ok, true);
  const purged = await purgeImportedMemory({ project, source: memory, label: "claude-shared", apply: true });
  assert.equal(purged.files, 1);
  await assert.rejects(access(memory));
  assert.match(await readFile(join(data.root, "_governance", ".harness", "knowledge", "imports", "claude-shared", "raw", "architecture.md"), "utf8"), /regla única/);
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
  assert.match(await readFile(adapter.path, "utf8"), /única memoria persistente autorizada/);
});

test("adapter global usa el proyecto actual y nunca queda ligado al proyecto de generación", async (t) => {
  const data = await fixture("harness-global-adapter-"); t.after(data.cleanup);
  await initializeKnowledge({ project: data.root, mode: "standalone" });
  const target = join(data.root, "global", "CLAUDE.md");
  const adapter = await syncClaudeAdapter({ project: data.root, target, dynamic: true });
  const content = await readFile(target, "utf8");
  assert.equal(adapter.adapter, "global-dynamic");
  assert.match(content, /adapter principal de Claude/);
  assert.match(content, /\$PROJECT_ROOT/);
  assert.doesNotMatch(content, new RegExp(data.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("conocimiento PROJECT queda local y requiere aprobación explícita", async (t) => {
  const data = await fixture("harness-proposal-"); t.after(data.cleanup);
  const project = join(data.root, "API"); const draft = join(data.root, "draft.md");
  await mkdir(project); await writeFile(draft, "Contrato de API compartido\n");
  await initializeKnowledge({ project: data.root, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  const proposal = await proposeKnowledge({ project, source: draft, scope: "PROJECT", kind: "API", title: "Contrato local" });
  await assert.rejects(approveKnowledge({ project, proposal: proposal.path }), /--apply/);
  const approved = await approveKnowledge({ project, proposal: proposal.path, apply: true });
  assert.match(approved.published, /API[\\/].harness[\\/]knowledge[\\/]published/);
  assert.equal((await searchKnowledge({ project, query: "Contrato API" })).matches.length, 1);
  const sibling = join(data.root, "RRHH"); await mkdir(sibling);
  assert.equal((await searchKnowledge({ project: sibling, query: "Contrato API" })).matches.length, 0);
});
