import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { fieldClass } from "#work/unit-fields";
import { readCodeRun, startCodeRun } from "#execution/code-run";
import { FIXTURE_EXECUTION_PROFILE, planningSession, updateAuthorizedUnit } from "./support/planning.mjs";
import { UNIT, proyecto, reclamar, soltar } from "./support/code-cycle.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

/**
 * `work:update` (A1, 10.0.0) es la U del CRUD de units: el planner cambia
 * cualquier campo suyo con la regla de su clase y deja una sola constancia,
 * `changes[]`. Lo que no es del planner, una unit cerrada o un cambio que no
 * cambia nada se rechazan sin escribir.
 */

const REASON = "El plan cambió tras las respuestas del Human-Gate";
const schema = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));

async function fixture(t, name, options = { kind: "general", writeSet: ["docs/**"] }) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-update-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return proyecto(parent, name, options);
}

const bytes = async (root) => readFile((await getWorkItem(root, UNIT)).path, "utf8");
const update = (root, spec) => updateAuthorizedUnit({ project: root, id: UNIT, spec, reason: REASON });

/** Por campo y estado: aceptado (null) o el rechazo esperado. */
const SPECS = { goal: { goal: "Un objetivo nuevo que el plan replanificado pide" }, risk: { risk: "high" } };
const TABLE = [
  ["READY", { goal: null, risk: null }],
  ["IN_PROGRESS", { goal: null, risk: null }],
  ["BLOCKED", { goal: null, risk: null }],
  ["AWAITING_AUDIT", { goal: null, risk: null }],
  // El contrato ya pasó su auditoría: cambiarlo no cambia lo que se aprobó. El riesgo se sigue corrigiendo.
  ["AWAITING_SECURITY_RETEST", { goal: /WORK-UPDATE-CERTIFIED/, risk: null }],
  ["DONE", { goal: /WORK-UPDATE-CLOSED/, risk: /WORK-UPDATE-CLOSED/ }],
];

for (const [status, expected] of TABLE) {
  for (const [field, outcome] of Object.entries(expected)) {
    test(`work:update de ${field} en ${status}: ${outcome ? "se rechaza sin escribir" : "se aplica con su constancia"}`, async (t) => {
      const root = await fixture(t, "tabla");
      if (status !== "READY") await updateWorkItem(root, UNIT, { status });
      const before = await getWorkItem(root, UNIT);
      if (outcome) {
        const raw = await bytes(root);
        await assert.rejects(update(root, SPECS[field]), outcome);
        assert.equal(await bytes(root), raw);
        return;
      }
      const { item, change } = await update(root, SPECS[field]);
      assert.equal(item[field], SPECS[field][field]);
      assert.equal(item.status, status, "cambiar un campo del planner no mueve el estado");
      assert.deepEqual(item.changes, [change]);
      assert.deepEqual(change.fields, [field]);
      assert.deepEqual(change.previous, { [field]: before.item[field] });
      assert.equal(change.status_when_changed, status);
      assert.equal(change.agent_id, "orchestrator");
      assert.equal(change.reason, REASON);
      assert.equal(change.run, null);
    });
  }
}

test("los campos que no son del planner se rechazan todos juntos, con su motivo, sin escribir", async (t) => {
  const root = await fixture(t, "clases");
  const raw = await bytes(root);
  const notPlanners = Object.keys(schema.properties).filter((name) => ["identity", "runtime", "legacy"].includes(fieldClass(name)));
  assert.ok(notPlanners.includes("kind") && notPlanners.includes("status") && notPlanners.includes("changes"));
  for (const name of notPlanners) {
    await assert.rejects(update(root, { [name]: "x" }), new RegExp(`^Error: WORK-UPDATE-FIELD: 1 campo\\(s\\) .*\\n  - ${name.replace("$", "\\$")}: `), name);
  }
  await assert.rejects(update(root, { kind: "code", goal: "Objetivo nuevo de la unit general", inventado: 1 }),
    (error) => {
      assert.match(error.message, /^WORK-UPDATE-FIELD: 2 campo\(s\)/);
      assert.deepEqual(error.errors.map((entry) => entry.split(":")[0]), ["kind", "inventado"]);
      assert.match(error.errors[0], /work:add --from FILE/, "el kind nombra la vía que sí lo cambia");
      return true;
    });
  assert.equal(await bytes(root), raw);
  await assert.rejects(update(root, {}), /WORK-UPDATE-INVALID: --from debe ser un objeto/);
  await assert.rejects(update(root, { goal: (await getWorkItem(root, UNIT)).item.goal }), /WORK-UPDATE-UNCHANGED/);
  assert.equal(await bytes(root), raw);
});

test("en kind=code, el perfil se declara y lo derivado del code_unit no se escribe aparte", async (t) => {
  const root = await fixture(t, "codigo", {});
  const before = (await getWorkItem(root, UNIT)).item;
  const raw = await bytes(root);
  for (const [spec, error] of [[{ read_set: ["src/**"] }, /read_set: en kind=code se deriva del code_unit/],
    [{ assigned_role: "auditor" }, /WORK-UPDATE-INVALID: CODE-UNIT-ROLE-MISMATCH: kind=code debe asignarse a developer o ui-ux/],
    [{ execution_profile: { deterministic: true } }, /EXECUTION-PROFILE-INCOMPLETE/]]) {
    await assert.rejects(update(root, spec), error, JSON.stringify(spec));
  }
  assert.equal(await bytes(root), raw);
  const declared = { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "high", justification: "El requisito admite varias lecturas" };
  const { item, change } = await update(root, { execution_profile: declared });
  assert.equal(item.execution_profile.ambiguity, "high");
  assert.equal(item.execution_profile.route, "control", "lo observable se deriva; la ambigüedad sube la ruta");
  assert.deepEqual(change.fields, ["execution_profile"]);
  assert.deepEqual(change.previous.execution_profile, before.execution_profile);
});

/**
 * Qué es interfaz lo decide una sola regla (U1, 21.2.1): una unit de código se
 * asigna a cualquiera de `CODE_ROLES`, también al cambiarla, como en work:add.
 * El caso de ITResolve: una unit de developer que escribe `.jsx` y `.css` en un
 * proyecto sin `ui.paths`, que el developer no implementa porque es interfaz.
 */
for (const open of [false, true]) {
  test(`una unit de código ${open ? "con su run abierto " : ""}se reasigna a ui-ux y next pasa al rol nuevo sin repetir el del developer`, async (t) => {
    const root = await fixture(t, open ? "ui-run" : "ui", {});
    const sessionId = await planningSession(root);
    if (open) {
      await startCodeRun({ project: root, workItemId: UNIT });
      await reclamar(root, "developer");
      // Un claim vivo del developer retiene el cambio: el developer escala y suelta.
      await assert.rejects(update(root, { assigned_role: "ui-ux" }), /WORK-UPDATE-CLAIM-LIVE/);
      await soltar(root);
    }
    const { item, change } = await update(root, { assigned_role: "ui-ux" });
    assert.equal(item.assigned_role, "ui-ux");
    assert.deepEqual(change.fields, ["assigned_role"]);
    assert.deepEqual(change.previous, { assigned_role: "developer" });
    if (open) {
      const run = await readCodeRun(root, UNIT);
      assert.equal(run.state === "COMPLETED" || run.state === "FAILED", false, "reasignar no cierra el run");
      assert.equal(change.run.run_id, run.run_id);
    } else await startCodeRun({ project: root, workItemId: UNIT });
    const after = (await nextAction({ project: root, sessionId })).next;
    assert.match(after.command, /ui-ux/);
    assert.doesNotMatch(after.command, /developer/);
    await assert.rejects(reclamar(root, "developer"), /requiere rol ui-ux/);
    assert.equal((await reclamar(root, "ui-ux", "ui-a")).role, "ui-ux");
  });
}

test("en kind=general, lo que la unit lee, escribe y acepta se cambia; el perfil no existe", async (t) => {
  const root = await fixture(t, "general");
  await assert.rejects(update(root, { execution_profile: FIXTURE_EXECUTION_PROFILE }), /execution_profile: sólo se admite con kind=code/);
  const { item, change } = await update(root, { read_set: ["docs/**", "README.md"], acceptance: ["La guía nombra work:update"] });
  assert.deepEqual(item.read_set, ["README.md", "docs/**"]);
  assert.deepEqual(change.fields, ["acceptance", "read_set"]);
});

test("riesgo y perfil de seguridad cambian juntos: l5 exige el perfil y dejar l5 lo quita", async (t) => {
  const root = await fixture(t, "seguridad", { kind: "general", writeSet: ["docs/**"] });
  await assert.rejects(update(root, { risk: "l5" }), /WORK-UPDATE-INVALID: work-item L5 requiere perfil security/);
  const security = { mode: "passive", phase: "discovery", surfaces: ["auth"], rollback: "Revertir el commit de la guía", safe_test: "node --version" };
  const { item } = await update(root, { risk: "l5", security });
  assert.deepEqual(item.security, { level: "L5", ...security, grants_automatic_permission: false });
  await assert.rejects(update(root, { risk: "high" }), /WORK-UPDATE-INVALID: perfil security sólo se admite para riesgo l5/);
  const lowered = await update(root, { risk: "high", security: null });
  assert.equal(lowered.item.security, null);
  assert.deepEqual(lowered.item.changes.map((entry) => entry.fields), [["risk", "security"], ["risk", "security"]]);
});

test("work:amend, work:risk y work:profile se retiraron en 10.0.0 y nombran work:update", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.match(help, /nilo work:update --id ID --from FILE --reason TEXT/);
  for (const command of ["work:amend", "work:risk", "work:profile"]) {
    assert.doesNotMatch(help, new RegExp(`nilo ${command}\\b`), `${command} sigue en la ayuda`);
    const result = spawnSync(process.execPath, [cli, command], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${command} se retiró en 10\\.0\\.0: .*nilo work:update --id ID --from FILE --reason TEXT`), command);
  }
});
