import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { readJson, sha256 } from "#core/json";
import { writeManagedJson } from "#core/paths";
import { validateProject } from "#validation/validate";
import { archiveDoneWork, reconcileWorkTree } from "#work/work-plan";
import { updateWorkItem } from "#work/work-items";
import { addQualityValidation } from "#quality/quality-validations";
import { configureAutonomy } from "#agents/relay-state";
import { approveSkill, registerSkill } from "#agents/capabilities";
import { approveConnector, registerConnector, revokeConnector } from "#agents/connectors";
import { publishKnowledgeFact } from "#knowledge/knowledge-facts";
import { approveKnowledge, proposeKnowledge, syncClaudeAdapter } from "#knowledge/knowledge";
import { initializeStorage, processSignals, submitSignal, updateStorageRecord } from "#runtime/storage";
import { configureDockerQualityRunner } from "#execution/execution";
import { setIsolation } from "#install/provision";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

// Invariante de 6.0.1: una escritura gobernada de un fichero gestionado no
// deja el manifest en deriva, y una edicion a mano del mismo fichero si.

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-managed-drift-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Managed drift" }));
  return { parent, root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const drift = async (root) => (await validateProject(root)).warnings.filter((warning) => warning.startsWith("managed modified"));

async function unit(root, id) {
  await addAuthorizedWorkItem({ project: root, id, goal: `Implementar la unit verificable ${id}`, risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
}

async function handEdit(root, relativePath) {
  const path = join(root, relativePath);
  await writeFile(path, `${await readFile(path, "utf8")}\n`);
}

const digest = "a".repeat(64);
const dockerInspect = async () => {
  const now = new Date().toISOString();
  return { exit_code: 0, stdout: `sha256:${digest}|\n`, stderr: "", started_at: now, finished_at: now };
};

// Cada caso ejecuta un comando gobernado y devuelve el fichero gestionado que escribió.
const WRITERS = [
  ["work:reconcile --apply recupera initiatives huérfanas", async ({ root }) => {
    // Punto de partida del reporte: manifest y plan coinciden, pero el árbol
    // tiene una initiative que el plan no registra.
    await unit(root, "UNIT-ONE");
    const plan = join(root, ".Nilo", "work", "work-plan.json");
    await writeFile(plan, `${JSON.stringify({ ...(await readJson(plan)), initiatives: [] }, null, 2)}\n`);
    const manifestPath = join(root, ".Nilo", "manifest.json");
    const manifest = await readJson(manifestPath);
    manifest.managed.find((entry) => entry.path === ".Nilo/work/work-plan.json").sha256 = sha256(await readFile(plan));
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    assert.deepEqual(await drift(root), []);
    assert.equal((await reconcileWorkTree({ project: root, apply: true })).applied, true);
    return ".Nilo/work/work-plan.json";
  }],
  ["archivar el trabajo DONE", async ({ root }) => {
    await unit(root, "UNIT-ONE");
    await updateWorkItem(root, "UNIT-ONE", { status: "DONE" });
    await archiveDoneWork({ project: root });
    return ".Nilo/work/work-plan.json";
  }],
  ["quality:validation:add", async ({ root }) => {
    await addQualityValidation({ project: root, id: "e2e-web", category: "e2e", scope: "apps/web", command: "./e2e.sh", apply: true });
    return ".Nilo/config.json";
  }],
  ["agents:autonomy", async ({ root }) => {
    await configureAutonomy({ project: root, enabled: false });
    return ".Nilo/config.json";
  }],
  ["isolation docker --apply y quality:runner:configure --apply", async ({ root }) => {
    await setIsolation({ project: root, mode: "docker", apply: true, deps: { ensureTools: async () => ({ status: "pending", tools: {} }) } });
    assert.deepEqual(await drift(root), []);
    await configureDockerQualityRunner({ project: root, image: `nilo-test@sha256:${digest}`, apply: true, invoke: dockerInspect });
    return ".Nilo/config.json";
  }],
  ["skills:approve", async ({ root, parent }) => {
    const source = join(parent, "skill");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "# Skill\nRevisa fixtures locales.\n");
    await registerSkill({ project: root, id: "ui-review", source, version: "1.0.0", scope: "PROJECT" });
    await approveSkill({ project: root, id: "ui-review", approvedBy: "owner", apply: true });
    return ".Nilo/capabilities/catalog.json";
  }],
  ["connectors:register, approve y revoke", async ({ root, parent }) => {
    const source = join(parent, "connector.json");
    await writeFile(source, JSON.stringify({ id: "fixture.connector", version: "1.0.0",
      operations: [{ id: "read-events", type: "read", requires_human_approval: false }],
      endpoints: ["https://example.invalid"], permissions: ["events:read"], secret_names: [] }));
    await registerConnector({ project: root, source });
    assert.deepEqual(await drift(root), []);
    await approveConnector({ project: root, id: "fixture.connector", approvedBy: "owner", apply: true });
    assert.deepEqual(await drift(root), []);
    await revokeConnector({ project: root, id: "fixture.connector", approvedBy: "owner", reason: "ya no hace falta", apply: true });
    return ".Nilo/connectors/catalog.json";
  }],
  ["knowledge:fact:publish", async ({ root }) => {
    await writeFile(join(root, "evidence.txt"), "hecho verificado\n");
    await publishKnowledgeFact({ project: root, key: "service.port", value: 8080, verifiedBy: "owner", apply: true,
      evidence: [{ path: "evidence.txt", sha256: sha256(await readFile(join(root, "evidence.txt"))) }] });
    return ".Nilo/knowledge/facts.json";
  }],
  ["knowledge:propose y approve", async ({ root, parent }) => {
    const source = join(parent, "deploy.md");
    await writeFile(source, "# Deploy\n\nPasos del despliegue.\n");
    const proposal = await proposeKnowledge({ project: root, source, title: "Deploy" });
    await approveKnowledge({ project: root, proposal: proposal.path, apply: true });
    return ".Nilo/knowledge/project/catalog.json";
  }],
  ["agents:sync reescribe el adapter de raíz", async ({ root }) => {
    await syncClaudeAdapter({ project: root });
    return "CLAUDE.md";
  }],
  ["storage:init, process y update", async ({ root }) => {
    await initializeStorage({ project: root });
    const signal = await submitSignal({ project: root, summary: "Un fallo observado en la cola de trabajo" });
    await processSignals({ project: root });
    assert.deepEqual(await drift(root), []);
    await updateStorageRecord({ project: root, id: signal.id, status: "RESOLVED", reason: "prueba de deriva completada" });
    return ".Nilo/storage/index/records.json";
  }],
];

for (const [name, write] of WRITERS) {
  test(`${name}: la escritura gobernada no deja deriva y la edición a mano sí`, async (t) => {
    const data = await fixture(); t.after(data.cleanup);
    assert.deepEqual(await drift(data.root), []);
    const written = await write(data);
    assert.deepEqual(await drift(data.root), []);
    await handEdit(data.root, written);
    assert.deepEqual(await drift(data.root), [`managed modified: ${written}`]);
  });
}

test("la escritura se reestampa en el manifest de la instalación dueña del fichero", async (t) => {
  // Un catálogo ECOSYSTEM vive en el `.Nilo/` de la autoridad: su huella es la
  // del manifest de esa instalación, no la del proyecto que ejecutó el comando.
  const project = await fixture(); t.after(project.cleanup);
  const authority = await fixture(); t.after(authority.cleanup);
  const before = await readJson(join(project.root, ".Nilo", "manifest.json"));
  const catalog = join(authority.root, ".Nilo", "capabilities", "catalog.json");
  const stamped = await writeManagedJson(catalog, { ...(await readJson(catalog)), entries: [] , note: "ecosystem" });
  assert.equal(stamped, sha256(await readFile(catalog)));
  assert.deepEqual(await drift(authority.root), []);
  assert.deepEqual(await readJson(join(project.root, ".Nilo", "manifest.json")), before);
});

test("un fichero sin entrada en el manifest, o fuera de un .Nilo, se escribe sin tocar el manifest", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const manifest = await readFile(join(data.root, ".Nilo", "manifest.json"), "utf8");
  assert.equal(await writeManagedJson(join(data.root, ".Nilo", "runtime", "loose.json"), { ok: true }), null);
  assert.equal(await writeManagedJson(join(data.parent, "outside.json"), { ok: true }), null);
  assert.deepEqual(await readJson(join(data.parent, "outside.json")), { ok: true });
  assert.equal(await readFile(join(data.root, ".Nilo", "manifest.json"), "utf8"), manifest);
});
