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
      assert.deepEqual(step.delegation, { role: "ui-ux", unit, risk: risks[unit], session_id: sessionId, provider,
        executor: { provider, surface: "subagent", why: "ui-ux corre en la sesión principal" } }, `${provider} ${unit}`);
      assert.match(step.command, new RegExp(`^nilo delegation:add --session-id ${sessionId} --id ${unit} --role ui-ux `), "el comando se compone igual");
    }
  }
});

/**
 * N2 (22.4.1): una sola decisión de admisión, atómica bajo el candado y
 * contando las delegaciones preparadas. Hasta 22.4.0 el tope se comprobaba
 * fuera del candado `control` y las `PREPARED` no contaban: dos delegaciones a
 * la vez (la sesión desatendida y la del propietario) pasaban del tope.
 */
test("N2: con delegaciones Opus a la vez el tope no se excede nunca, y el rechazo nombra a las vivas", async (t) => {
  const { createDelegation: prepare } = await import("#agents/agents");
  for (const limit of [1, 2]) {
    const data = await proyecto(t, limit);
    const desatendida = await startAgentSession({ project: data.root, provider: "claude" });
    const sessions = [data.sessionId, desatendida.session_id];
    // Tres delegaciones Opus a la vez desde dos sesiones, sin confirmar: quedan PREPARED.
    const results = await Promise.allSettled(["a", "b", "c"].map((letra, index) => prepare({ project: data.root, sessionId: sessions[index % 2],
      id: data.units[letra], role: "ui-ux", agentId: `ui-${letra}`, mode: "sequential", objective: "Diseñar e implementar la pantalla de la unit." })));
    const admitted = results.filter((result) => result.status === "fulfilled");
    assert.equal(admitted.length, limit, `tope ${limit}: entran exactamente ${limit}`);
    for (const rejected of results.filter((result) => result.status === "rejected")) {
      assert.match(rejected.reason.message, new RegExp(`DELEGATION-OPUS-CAP: hay ${limit} subagentes Opus vivos y el tope es ${limit}: .*preparada`));
    }
    assert.equal((await opusCapacity(data.root)).live.length, limit);
    // Una preparada seguida de otra tampoco pasa, y next no la propone.
    const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
    const proposed = emittedCommands(payload).filter((command) => /^nilo delegation:add .* --role ui-ux /.test(command) && !/--id \S*UI-D /.test(command));
    assert.deepEqual(proposed, [], `tope ${limit}: next no propone otra Opus`);
    // Una de Sonnet (riesgo low) entra igual.
    assert.equal((await prepare({ project: data.root, sessionId: data.sessionId, id: data.units.d, role: "ui-ux", agentId: "ui-d", mode: "sequential",
      objective: "Diseñar e implementar la pantalla de la unit." })).model, "sonnet");
  }
});

test("N2: una preparada vencida deja de contar y next propone resolverla; volver a delegar al mismo agente vivo no suma", async (t) => {
  const { createDelegation: prepare } = await import("#agents/agents");
  const { listDelegations } = await import("#agents/delegation-store");
  const data = await proyecto(t, 1);
  const preparada = await prepare({ project: data.root, sessionId: data.sessionId, id: data.units.a, role: "ui-ux", agentId: "ui-a", mode: "sequential",
    objective: "Diseñar e implementar la pantalla de la unit." });
  await assert.rejects(data.delegar("b"), /DELEGATION-OPUS-CAP: .*ui-a \(ui-ux de UI-A, preparada\)/);
  // Pasa el plazo de un claim sin confirmarse.
  const path = join(harnessPaths(data.root).runtime, "agents", "delegations", `${preparada.delegation_id}.json`);
  await writeFile(path, JSON.stringify({ ...(await readJson(path)), prepared_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString() }));
  assert.deepEqual((await opusCapacity(data.root)).live, [], "la vencida no retiene el tope");
  const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
  const forA = payload.launch?.units?.find((entry) => entry.unit === data.units.a);
  assert.ok(/venció sin confirmarse/.test(payload.next.why ?? "") || forA?.command === "nilo delegation:list",
    `next propone resolver la vencida: ${JSON.stringify(payload.next)} ${JSON.stringify(forA)}`);
  assert.equal((await listDelegations(data.root)).find((entry) => entry.delegation_id === preparada.delegation_id).status, "PREPARED", "next no la toca");
  // Con el sitio libre entra b, ya confirmada y con su claim; volver a delegar a ui-b no suma otro.
  await data.delegar("b"); await data.reclamar("b");
  await assert.rejects(data.delegar("c"), /DELEGATION-OPUS-CAP/);
  assert.equal((await data.delegar("b")).model, "opus");
});
