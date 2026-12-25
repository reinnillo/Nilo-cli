import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { RETIRED_PATHS, isRetiredPath } from "#install/retired-paths";
import { exists } from "#core/paths";
import { readJson, sha256 } from "#core/json";
import { writeManagedJson } from "#core/paths";
import { validateProject } from "#validation/validate";
import { archiveDoneWork, reconcileWorkTree } from "#work/work-plan";
import { updateWorkItem } from "#work/work-items";
import { addQualityValidation } from "#quality/quality-validations";
import { configureAutonomy } from "#agents/relay-state";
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
  // Un fichero gestionado de la autoridad vive en su `.Nilo/`: su huella es la
  // del manifest de esa instalación, no la del proyecto que ejecutó el comando.
  const project = await fixture(); t.after(project.cleanup);
  const authority = await fixture(); t.after(authority.cleanup);
  const before = await readJson(join(project.root, ".Nilo", "manifest.json"));
  const catalog = join(authority.root, ".Nilo", "roles", "catalog.json");
  const stamped = await writeManagedJson(catalog, { ...(await readJson(catalog)), note: "ecosystem" });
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

// VD2 (1.7.4): la entrada de un fichero retirado sólo salía si ese upgrade lo borraba; si ya no estaba, avisaba para siempre.
test("VD2: al actualizar, lo que Nilo retiró sale del manifest con el fichero y sin él; lo vigente que falta sigue avisando, y se repone", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const manifestPath = join(data.root, ".Nilo", "manifest.json");
  const manifest = await readJson(manifestPath);
  const retired = [...Object.values(RETIRED_PATHS).flatMap((entry) => [...entry.files, ...entry.shipped, ...entry.directories.map((path) => `${path}/x.json`)]), ".Nilo/prompts/planner.md"];
  const present = ".Nilo/guides/flash.md";
  await writeFile(join(data.root, present), "# retirada\n");
  manifest.managed.push(...retired.map((path) => ({ path, sha256: "0".repeat(64), kind: "harness" })));
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const current = ".Nilo/ROLES.md";
  await rm(join(data.root, current));
  const missing = async () => (await validateProject(data.root)).warnings.filter((warning) => warning.startsWith("managed missing"));
  assert.ok((await missing()).includes(`managed missing: ${current}; lo repone nilo upgrade --apply`));
  assert.equal((await missing()).length, retired.length, "todas menos la que está, y la vigente");

  await applyUpgrade({ project: data.root, apply: true });
  assert.deepEqual(await missing(), []);
  assert.deepEqual((await readJson(manifestPath)).managed.filter((entry) => isRetiredPath(entry.path)), []);
  assert.deepEqual([await exists(join(data.root, present)), await exists(join(data.root, current))], [false, true]);
});

test("VD2: nada de lo que Nilo instala hoy está en la lista de lo retirado", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  assert.deepEqual((await readJson(join(data.root, ".Nilo", "manifest.json"))).managed.filter((entry) => isRetiredPath(entry.path)), []);
});
