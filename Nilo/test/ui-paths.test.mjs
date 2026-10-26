import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { bindClaim, claimWorkItem } from "#work/claims";
import { writeDecision } from "#work/reservations";
import { getWorkItem } from "#work/work-items";
import { readUiPaths, uiPathsCommand } from "#work/ui-paths";
import { FIXTURE_EXECUTION_PROFILE, addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * Rutas de interfaz (R2, 14.0.0): `config.ui.paths` dice qué es interfaz, y sólo
 * el agente UI/UX la escribe. `work:add` y `work:update` rechazan una unit de otro
 * rol que la toca, y el gate de escritura deniega a quien no trabaja una unit suya.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-ui-paths-${process.pid}`);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nilo-ui-paths-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "UI paths", docsProfile: "minimal" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const codeUnit = (id, writeSet) => ({ id, title: `Unit ${id}`, objective: { outcome: "Cambia lo que declara", non_goals: ["Nada más"] },
  scope: { read_paths: ["src/**"], write_paths: writeSet, forbidden_paths: [], max_files_changed: 3 },
  contract: { inputs: ["nada"], outputs: ["el cambio"], invariants: ["ninguno"], edge_cases: ["ninguno"] },
  implementation_guidance: { required: ["Hacerlo"], forbidden: ["Otra cosa"], references: ["README.md"] },
  acceptance: { checks: ["La prueba pasa"], test_command: "node --version" } });

/** Una unit de código del rol dado que escribe `writeSet`. */
const code = (root, id, role, writeSet) => ({ project: root, id, goal: `Unit ${id} que escribe ${writeSet.join(", ")}`, kind: "code", risk: "medium",
  assignedRole: role, readSet: ["src/**"], writeSet, acceptance: ["La prueba pasa"], tests: ["node --version"],
  executionProfile: FIXTURE_EXECUTION_PROFILE, codeUnit: codeUnit(id, writeSet) });

test("ui:paths las fija y las lee, y upgrade las conserva", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  assert.deepEqual(await readUiPaths(root), [], "sin declarar no hay interfaz reservada");
  assert.deepEqual((await uiPathsCommand({ project: root, paths: ["src/ui/**", "assets\\img/**", "src/ui/**"] })).paths, ["assets/img/**", "src/ui/**"]);
  assert.deepEqual((await uiPathsCommand({ project: root })).paths, ["assets/img/**", "src/ui/**"]);
  await applyUpgrade({ project: root, apply: true });
  assert.deepEqual(JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8")).ui, { paths: ["assets/img/**", "src/ui/**"] });
});

test("work:add y work:update reservan la interfaz al agente UI/UX", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await uiPathsCommand({ project: root, paths: ["src/ui/**"] });
  // La familia de write-sets que tocan la interfaz: dentro o encima de ella.
  for (const [index, writeSet] of [["src/ui/boton.css"], ["src/ui/**"], ["src/**"]].entries()) {
    await assert.rejects(() => addAuthorizedWorkItem(code(root, `DEV-${index}`, "developer", writeSet)), /UI-PATHS-RESERVED/, writeSet.join(","));
  }
  await addAuthorizedWorkItem(code(root, "UI-OK", "ui-ux", ["src/ui/**"]));
  await addAuthorizedWorkItem(code(root, "API-OK", "developer", ["src/core/**"]));
  const current = (await getWorkItem(root, "API-OK")).item.code_unit;
  const widened = { ...current, scope: { ...current.scope, write_paths: ["src/core/**", "src/ui/menu.css"] } };
  await assert.rejects(() => updateAuthorizedUnit({ project: root, id: "API-OK", spec: { code_unit: widened },
    reason: "Amplía el write-set hacia la interfaz" }), /UI-PATHS-RESERVED: .*src\/ui\/menu\.css/);
});

test("el gate de escritura sólo deja escribir la interfaz a quien trabaja una unit del agente UI/UX", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await addAuthorizedWorkItem(code(root, "UI-UNIT", "ui-ux", ["src/ui/**"]));
  await addAuthorizedWorkItem(code(root, "API-UNIT", "developer", ["src/core/**"]));
  const ui = await claimWorkItem({ project: root, id: "UI-UNIT", owner: "ui-1", role: "ui-ux", ttlSeconds: 600 });
  const api = await claimWorkItem({ project: root, id: "API-UNIT", owner: "dev-1", role: "developer", ttlSeconds: 600 });
  await bindClaim({ project: root, claimId: ui.claim_id, agentId: "ag-ui" });
  await bindClaim({ project: root, claimId: api.claim_id, agentId: "ag-dev" });
  // Sin rutas declaradas, una ruta libre se suma a la reserva de quien escribe.
  assert.equal((await writeDecision(root, "public/logo.svg", { agentId: "ag-dev" })).decision, "allow");
  await uiPathsCommand({ project: root, paths: ["src/ui/**", "public/**"] });
  for (const agentId of [null, "ag-dev", "ag-desconocido"]) {
    const verdict = await writeDecision(root, "public/logo.svg", { agentId });
    assert.equal(verdict.decision, "deny", String(agentId));
    assert.match(verdict.reason, /public\/logo\.svg es interfaz \(config\.ui\.paths\): sólo la escribe el agente UI\/UX/);
  }
  assert.equal((await writeDecision(root, "public/logo.svg", { agentId: "ag-ui" })).decision, "allow");
  assert.equal((await writeDecision(root, "src/ui/boton.css", { agentId: "ag-ui" })).decision, "allow");
  // Lo que no es interfaz sigue la regla de las reservas.
  assert.equal((await writeDecision(root, "src/core/x.mjs", { agentId: "ag-dev" })).decision, "allow");
  assert.equal((await writeDecision(root, ".Nilo/docs/nota.md", { agentId: null })).decision, "allow", "el estado del arnés no es interfaz");
});
