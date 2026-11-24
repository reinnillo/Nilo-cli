import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { unitFile } from "#work/unit-ref";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { claimWorkItem } from "#work/claims";
import { opusCapacity } from "#agents/opus-cap";
import { validateProject } from "#validation/validate";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { checkedNextAction as nextAction, emittedCommands } from "./support/next-contract.mjs";

/**
 * A3 (20.1.0): tope de subagentes Opus vivos a la vez. Vive mientras su
 * subagente tiene un claim vigente; lo leen `delegation:add` y `next`.
 */

async function proyecto(t, limit) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-opus-cap-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "tope");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tope Opus" }));
  const root = await resolveProject(created);
  if (limit !== undefined) {
    const path = join(root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, max_parallel_opus: limit } }, null, 2)}\n`);
  }
  const units = {};
  for (const [letra, risk] of [["a", "medium"], ["b", "medium"], ["c", "medium"], ["d", "low"]]) {
    const area = `src/${letra}/**`;
    const unit = { ...CODE_UNIT, id: `UI-${letra.toUpperCase()}`, scope: { ...CODE_UNIT.scope, read_paths: [area], write_paths: [area] } };
    units[letra] = (await addAuthorizedWorkItem({ project: root, id: unit.id, goal: `Pantalla ${letra} del agente UI/UX`, kind: "code", risk,
      readSet: [area], writeSet: [area], acceptance: unit.acceptance.checks, tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "ui-ux" })).id;
  }
  const session = await startAgentSession({ project: root, provider: "claude" });
  const delegar = (letra, agentId = `ui-${letra}`) => createDelegation({ project: root, sessionId: session.session_id, id: units[letra], role: "ui-ux",
    agentId, mode: "sequential", objective: "Diseñar e implementar la pantalla de la unit." });
  const reclamar = (letra, owner = `ui-${letra}`) => claimWorkItem({ project: root, id: units[letra], owner, role: "ui-ux", ttlSeconds: 900 });
  return { root, units, delegar, reclamar, sessionId: session.session_id };
}

test("con el tope lleno, delegation:add rechaza otro Opus nombrando a los vivos; uno en Sonnet o volver a uno vivo sí entra", async (t) => {
  const data = await proyecto(t, 2);
  for (const letra of ["a", "b"]) { await data.delegar(letra); await data.reclamar(letra); }
  const capacity = await opusCapacity(data.root);
  assert.deepEqual([capacity.limit, capacity.full, capacity.live.map((entry) => entry.agent_id)], [2, true, ["ui-a", "ui-b"]]);
  await assert.rejects(data.delegar("c"), /DELEGATION-OPUS-CAP: hay 2 subagentes Opus vivos y el tope es 2: ui-a \(ui-ux de UI-A\), ui-b \(ui-ux de UI-B\)\. .*agent_runtime\.max_parallel_opus/);
  assert.equal((await data.delegar("d")).model, "sonnet", "una unit de riesgo low baja a Sonnet (A1) y no cuenta");
  assert.equal((await data.delegar("a")).model, "opus", "volver a delegar a un subagente vivo no suma otro");

  // next no propone la delegación que se rechazaría: la deja esperando con su motivo.
  const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
  assert.equal(emittedCommands(payload).some((command) => /delegation:add .*--id UI-C /.test(command)), false);
  const espera = payload.launch?.waiting?.find((entry) => entry.unit === data.units.c) ?? (payload.next.capped ? payload.next : null);
  assert.ok(espera, JSON.stringify(payload.next));
  assert.match(espera.detail ?? espera.why, /tope de subagentes Opus vivos \(2\) está lleno: ui-a .*ui-b/);
});

test("un claim vencido libera su sitio, y con el tope a 0 no hay tope", async (t) => {
  const data = await proyecto(t, 2);
  for (const letra of ["a", "b"]) { await data.delegar(letra); await data.reclamar(letra); }
  await assert.rejects(data.delegar("c"), /DELEGATION-OPUS-CAP/);
  const path = unitFile(harnessPaths(data.root).claims, data.units.a);
  await writeFile(path, JSON.stringify({ ...(await readJson(path)), expires_at: new Date(Date.now() - 1000).toISOString() }));
  assert.equal((await data.delegar("c")).model, "opus", "el claim vencido de ui-a ya no retiene el tope");

  const sinTope = await proyecto(t, 0);
  for (const letra of ["a", "b", "c"]) { await sinTope.delegar(letra); await sinTope.reclamar(letra); }
  assert.deepEqual([(await opusCapacity(sinTope.root)).full, (await opusCapacity(sinTope.root)).limit], [false, 0]);
  assert.equal((await validateProject(sinTope.root)).errors.some((error) => /max_parallel_opus/.test(error)), false, "la clave es de la config");
});

test("sin declararlo, el tope es 4", async (t) => {
  const data = await proyecto(t);
  assert.deepEqual([(await opusCapacity(data.root)).limit, (await opusCapacity(data.root)).full], [4, false]);
});

/**
 * N1 (22.4.1): el paso de `next` que delega lleva su intención estructurada —
 * rol, unit o bloque, riesgo, la sesión que delega y su proveedor—, puesta
 * donde se crea. Hasta 22.4.0 el tope y el lote volvían a leer el rol del texto
 * del comando y tomaban el proveedor de la primera sesión de la lista.
 */
test("N1: cada paso que delega nombra su rol, su unit, su riesgo y la sesión que delega con su proveedor", async (t) => {
  const data = await proyecto(t, 4);
  const codex = await startAgentSession({ project: data.root, provider: "codex" });
  const risks = { [data.units.a]: "medium", [data.units.b]: "medium", [data.units.c]: "medium", [data.units.d]: "low" };
  for (const [sessionId, provider] of [[codex.session_id, "codex"], [data.sessionId, "claude"]]) {
    const payload = await nextAction({ project: data.root, sessionId });
    const steps = [payload.next, ...(payload.launch?.units ?? [])].filter((step) => /^nilo delegation:add /.test(step?.command ?? ""));
    assert.ok(steps.length >= 2, `${provider}: next propone delegaciones (${JSON.stringify(payload.next)})`);
    for (const step of steps) {
      const unit = step.command.match(/--id (\S+)/)[1];
      assert.deepEqual(step.delegation, { role: "ui-ux", unit, risk: risks[unit], session_id: sessionId, provider }, `${provider} ${unit}`);
      assert.match(step.command, new RegExp(`^nilo delegation:add --session-id ${sessionId} --id ${unit} --role ui-ux `), "el comando se compone igual");
    }
  }
});
