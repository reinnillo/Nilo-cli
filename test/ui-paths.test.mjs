import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "UI paths" }));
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
    assert.match(verdict.reason, /UI-PATHS-RESERVED: public\/logo\.svg/);
  }
  assert.equal((await writeDecision(root, "public/logo.svg", { agentId: "ag-ui" })).decision, "allow");
  assert.equal((await writeDecision(root, "src/ui/boton.css", { agentId: "ag-ui" })).decision, "allow");
  // Lo que no es interfaz sigue la regla de las reservas.
  assert.equal((await writeDecision(root, "src/core/x.mjs", { agentId: "ag-dev" })).decision, "allow");
  assert.equal((await writeDecision(root, ".Nilo/docs/nota.md", { agentId: null })).decision, "allow", "el estado del arnés no es interfaz");
});

test("una unit no visual permite lógica en carpetas de interfaz y el gate conserva la clasificación", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await uiPathsCommand({ project: root, paths: ["apps/*/src/**"] });
  const writes = ["apps/web/src/api/client.ts", "apps/web/src/hooks/use-client.test.ts"];
  await addAuthorizedWorkItem({ ...code(root, "LOGIC-OK", "developer", writes), risk: "high", visual: false });
  assert.equal((await getWorkItem(root, "LOGIC-OK")).item.visual, false);
  const claim = await claimWorkItem({ project: root, id: "LOGIC-OK", owner: "dev-logic", role: "developer", ttlSeconds: 600 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "ag-logic" });
  for (const path of [...writes, "apps/web/src/api/extra.ts"]) {
    assert.equal((await writeDecision(root, path, { agentId: "ag-logic" })).decision, "allow", path);
  }
  for (const path of ["apps/web/src/menu.css", "apps/web/src/menu.scss", "apps/web/src/Menu.tsx", "apps/web/src/locales/es.json", "public/logo.svg"]) {
    const verdict = await writeDecision(root, path, { agentId: "ag-logic" });
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /UI-VISUAL-MISMATCH/);
  }
});

test("visual false rechaza señales del write-set, incluso fuera de ui.paths, y work:update no las encubre", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await uiPathsCommand({ project: root, paths: ["apps/*/src/**"] });
  for (const [index, path] of ["apps/web/src/menu.css", "apps/web/src/menu.scss", "apps/web/src/Menu.tsx", "outside/Menu.jsx", "public/logo.svg", "apps/web/src/**"].entries()) {
    await assert.rejects(() => addAuthorizedWorkItem({ ...code(root, `FALSE-${index}`, "developer", [path]), visual: false }),
      (error) => error.code === "UI-VISUAL-MISMATCH" && error.message.includes(path));
  }
  await addAuthorizedWorkItem(code(root, "CHANGE-VISUAL", "developer", ["src/core/client.ts"]));
  await updateAuthorizedUnit({ project: root, id: "CHANGE-VISUAL", spec: { visual: false }, reason: "Declara que sólo cambia lógica interna" });
  assert.equal((await getWorkItem(root, "CHANGE-VISUAL")).item.visual, false);
  await assert.rejects(() => updateAuthorizedUnit({ project: root, id: "CHANGE-VISUAL", spec: { visual: true },
    reason: "El trabajo ahora cambia lo que se ve" }), /UI-PATHS-RESERVED/);
  const unit = (await getWorkItem(root, "CHANGE-VISUAL")).item.code_unit;
  await assert.rejects(() => updateAuthorizedUnit({ project: root, id: "CHANGE-VISUAL", spec: {
    code_unit: { ...unit, scope: { ...unit.scope, write_paths: ["src/core/menu.css"] } } },
  reason: "Añade estilos al alcance de la unit" }), /UI-VISUAL-MISMATCH/);
  for (const visual of [null, "false", 0]) {
    await assert.rejects(() => addAuthorizedWorkItem({ ...code(root, "BAD-VISUAL", "developer", ["src/core/client.ts"]), visual }), /visual.*boolean/);
  }
});

test("las señales del proyecto se suman a los estilos y se usan al registrar y al escribir", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...config, ui: { paths: ["apps/*/src/**"], visual_signals: ["**/render/*.ts", "**/copy/*.json"] } }));
  for (const [index, path] of ["apps/web/src/render/menu.ts", "apps/web/src/copy/es.json", "apps/web/src/menu.css"].entries()) {
    await assert.rejects(() => addAuthorizedWorkItem({ ...code(root, `SIGNAL-${index}`, "developer", [path]), visual: false }), /UI-VISUAL-MISMATCH/);
  }
  await addAuthorizedWorkItem({ ...code(root, "SIGNAL-LOGIC", "developer", ["apps/web/src/api/client.ts"]), risk: "high", visual: false });
  const claim = await claimWorkItem({ project: root, id: "SIGNAL-LOGIC", owner: "dev-signal", role: "developer", ttlSeconds: 600 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "ag-signal" });
  assert.match((await writeDecision(root, "apps/web/src/render/menu.ts", { agentId: "ag-signal" })).reason, /UI-VISUAL-MISMATCH/);
  await writeFile(configPath, JSON.stringify({ ...config, ui: { paths: ["apps/*/src/**"], visual_signals: ["**/api/*.ts"] } }));
  assert.match((await writeDecision(root, "apps/web/src/hooks/client.ts", { agentId: "ag-signal" })).reason,
    /UI-VISUAL-MISMATCH: .*apps\/web\/src\/api\/client.ts/, "una señal nueva del proyecto también revisa el write-set completo");
});

test("varias units del mismo agente conservan la reserva visual y no eluden visual false", async (t) => {
  for (const visual of [undefined, false]) {
    const { root, cleanup } = await fixture(); t.after(cleanup);
    await uiPathsCommand({ project: root, paths: ["src/ui/**", "public/**"] });
    const specs = visual === false
      ? [code(root, "MULTI-ONE", "developer", ["src/core/one.mjs"]), code(root, "MULTI-TWO", "developer", ["lib/two.mjs"])]
      : [code(root, "MULTI-ONE", "ui-ux", ["src/ui/menu.css"]), code(root, "MULTI-TWO", "developer", ["src/core/one.mjs"])];
    for (const spec of specs) {
      await addAuthorizedWorkItem({ ...spec, ...(visual === undefined ? {} : { visual }) });
      const claim = await claimWorkItem({ project: root, id: spec.id, owner: spec.id, role: spec.assignedRole, ttlSeconds: 600 });
      await bindClaim({ project: root, claimId: claim.claim_id, agentId: "ag-multi" });
    }
    const verdict = await writeDecision(root, visual === false ? "styles/menu.css" : "public/logo.svg", { agentId: "ag-multi" });
    assert.equal(verdict.decision, visual === false ? "deny" : "allow");
    if (visual === false) assert.match(verdict.reason, /UI-VISUAL-MISMATCH/);
  }
});
