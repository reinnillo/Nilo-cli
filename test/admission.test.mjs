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
import { admissionCapacity } from "#agents/admission";
import { readStages } from "#runtime/timing-ledger";

/** Lo que mide la admisión para los subagentes pesados de Claude (C1, 22.5.0). */
const opusCapacity = async (root) => { const bucket = (await admissionCapacity(root)).heavy.claude; return { ...bucket, full: bucket.free === 0 }; };
import { validateProject } from "#validation/validate";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { checkedNextAction as nextAction, emittedCommands } from "./support/next-contract.mjs";
import { initRepository } from "./support/git-repo.mjs";

/**
 * A3 (20.1.0): tope de subagentes Opus vivos a la vez. Vive mientras su
 * subagente tiene un claim vigente; lo leen `delegation:add` y `next`.
 */

async function proyecto(t, limit) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-opus-cap-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "tope");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tope Opus" }));
  const root = await resolveProject(created);
  if (limit !== undefined) {
    const path = join(root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { claude: { heavy: limit } } } }, null, 2)}\n`);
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
  const coordination = await readStages(data.root, { kind: "coordination" });
  assert.equal(coordination.length, 2);
  assert.ok(coordination.every((stage) => stage.delegation && stage.started_at && stage.ended_at));
  const capacity = await opusCapacity(data.root);
  assert.deepEqual([capacity.limit, capacity.full, capacity.live.map((entry) => entry.agent_id)], [2, true, ["ui-a", "ui-b"]]);
  await assert.rejects(data.delegar("c"), /DELEGATION-OPUS-CAP: hay 2 subagentes pesados de claude vivos y el límite es 2 \(agent_runtime\.limits\.claude\.heavy\): ui-a \(ui-ux de UI-A\), ui-b \(ui-ux de UI-B\)\. .*agent_runtime\.limits\.claude\.heavy/);
  assert.equal((await data.delegar("d")).model, "sonnet", "una unit de riesgo low baja a Sonnet (A1) y no cuenta");
  assert.equal((await data.delegar("a")).model, "opus", "volver a delegar a un subagente vivo no suma otro");

  // next no propone la delegación que se rechazaría: la deja esperando con su motivo.
  const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
  assert.equal(emittedCommands(payload).some((command) => /delegation:add .*--id UI-C /.test(command)), false);
  const espera = payload.launch?.waiting?.find((entry) => entry.unit === data.units.c) ?? (payload.next.capped ? payload.next : null);
  assert.ok(espera, JSON.stringify(payload.next));
  assert.match(espera.detail ?? espera.why, /subagentes pesados de claude vivos y el límite es 2.*: ui-a .*ui-b/);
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
  assert.equal((await validateProject(sinTope.root)).errors.some((error) => /limits/.test(error)), false, "la clave es de la config");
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
      assert.match(rejected.reason.message, new RegExp(`DELEGATION-OPUS-CAP: hay ${limit} subagentes pesados de claude vivos y el límite es ${limit}.*: .*preparada`));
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

test("C1: una sola admisión para subagentes y runs externos: límite por proveedor y clase, runs externos, pausa con su vuelta, la máquina y el modelo sin clase", async () => {
  const { admission, localProcessLimit, limitsProblems } = await import("#agents/admission");
  const capacity = { heavy: { claude: { limit: 1, live: [{ agent_id: "a", role: "ui-ux", target: "U-1", status: "DISPATCHED" }], free: 0 }, codex: { limit: 4, live: [], free: 4 } },
    external: { claude: { limit: 2, live: [{ run_id: "ext-1" }, { run_id: "ext-2" }], free: 0, pauses: [] },
      codex: { limit: 2, live: [], free: 2, pauses: [{ provider: "codex", account: "default", reason: "EXHAUSTED", until: "2026-11-24T15:00:00.000Z" }] },
      gemini: { limit: 2, live: [], free: 2, pauses: [] } },
    local: { limit: 1, live: 0 } };
  assert.match(admission(capacity, { provider: "claude", model: "opus" }).why, /límite es 1 \(agent_runtime\.limits\.claude\.heavy\)/);
  assert.equal(admission(capacity, { provider: "claude", model: "sonnet" }).admitted, true, "un modelo ligero no cuenta");
  const unknown = admission({ ...capacity, heavy: { ...capacity.heavy, codex: { limit: 1, live: [{ agent_id: "x", role: "developer", target: "U", status: "PREPARED" }], free: 0 } } },
    { provider: "codex", model: null });
  assert.equal(unknown.admitted, false);
  assert.match(unknown.why, /no tiene clase y cuenta como pesado/);
  assert.match(admission(capacity, { kind: "external-run", provider: "claude" }).why, /2 runs de claude vivos y el límite es 2/);
  const paused = admission(capacity, { kind: "external-run", provider: "codex" });
  assert.deepEqual([paused.admitted, paused.until], [false, "2026-11-24T15:00:00.000Z"]);
  const busy = admission({ ...capacity, local: { limit: 1, live: 1 } }, { kind: "external-run", provider: "gemini" });
  assert.match(busy.why, /la máquina ya corre 1 procesos de CLI de Nilo y deja 1/);
  assert.equal(admission(capacity, { kind: "external-run", provider: "gemini" }).admitted, true);
  assert.equal(admission(capacity, { kind: "external-run", provider: "gemini", reserved: 1 }).admitted, false, "lo ya propuesto se descuenta");
  assert.deepEqual([localProcessLimit(16), localProcessLimit(1), localProcessLimit(Number.NaN)], [8, 1, 1]);
  assert.deepEqual(limitsProblems({ claude: { heavy: 2, external_runs: 0 } }), []);
  assert.match(limitsProblems({ claude: { heavy: -1, otro: 1 } }).join(), /heavy es un entero.*sólo subagents, heavy, external_runs|sólo subagents, heavy, external_runs.*heavy es un entero/);
  assert.deepEqual(limitsProblems({ unattended_batch: 0, claude: { subagents: 6 } }), []);
  assert.match(limitsProblems({ unattended_batch: -2 }).join(), /unattended_batch es un entero/);
});

test("C1: un run de rol cuenta una sola vez: desde que su delegación se prepara hasta que se confirma, aunque su run ya exista", async (t) => {
  const { writeExternalRun } = await import("#agents/external-runs");
  const data = await proyecto(t);
  const now = new Date().toISOString();
  const directory = join(harnessPaths(data.root).runtime, "agents", "delegations");
  await mkdir(directory, { recursive: true });
  // La ventana del candado: la delegación sigue PREPARED y su run ya está escrito (startRoleRun antes de DISPATCHED).
  for (const [id, withRun] of [["D-CON-RUN", true], ["D-SIN-RUN", false]]) {
    await writeFile(join(directory, `${id}.json`), JSON.stringify({ delegation_id: id, work_item_id: data.units.a, agent_id: `dev-${id}`, from_role: "orchestrator",
      to_role: "developer", status: "PREPARED", prepared_at: now, executor: { provider: "claude", surface: "external-cli" } }));
    if (withRun) {
      await writeExternalRun(data.root, { schema_version: "1.0.0", run_id: "ext-abcd1234-0a1b2c", session_id: data.sessionId, provider: "claude", access: "role",
        role_run: { delegation_id: id, role: "developer", agent_id: `dev-${id}` }, work_item_id: data.units.a, status: "RUNNING", started_at: now, heartbeat_at: now });
    }
  }
  const live = (await admissionCapacity(data.root)).external.claude.live.map((entry) => entry.run_id).sort();
  assert.deepEqual(live, ["(preparada D-SIN-RUN)", "ext-abcd1234-0a1b2c"], "el run y la preparada que todavía no lo tiene; la suya no se cuenta otra vez");
});

test("C1: unos límites ilegibles dejan los seguros por defecto y lo dicen; validate los rechaza", async (t) => {
  const data = await proyecto(t);
  const path = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { claude: { heavy: "muchos" } } } }));
  const capacity = await admissionCapacity(data.root);
  assert.equal(capacity.heavy.claude.limit, 4);
  assert.match(capacity.fallback, /límites seguros por defecto: limits\.claude\.heavy es un entero/);
  assert.ok((await validateProject(data.root)).errors.some((error) => /config-agent-limits/.test(error)));
});

/**
 * CO1 (1.5.0): el 14 de diciembre un despertar lanzó seis units de una initiative,
 * cada una con un subagente Sonnet, y la cuenta se agotó en once minutos. Lo
 * ligero no contaba en ningún tope y el lote salía entero. Ahora todos los
 * subagentes vivos cuentan (`limits.<proveedor>.subagents`, 4) y una sesión
 * desatendida no lanza más de `limits.unattended_batch` (2) units a la vez.
 */
async function proyectoLigero(t, limits = undefined, count = 6) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-capacity-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "ligero");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tope ligero" }));
  const root = await resolveProject(created);
  if (limits !== undefined) {
    const path = join(root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits } }, null, 2)}\n`);
  }
  const units = [];
  for (let index = 1; index <= count; index += 1) {
    const area = `src/p${index}/**`;
    const unit = { ...CODE_UNIT, id: `UI-P${index}`, scope: { ...CODE_UNIT.scope, read_paths: [area], write_paths: [area] } };
    units.push((await addAuthorizedWorkItem({ project: root, id: unit.id, goal: `Pantalla ${index} del agente UI/UX`, kind: "code", risk: "low",
      readSet: [area], writeSet: [area], acceptance: unit.acceptance.checks, tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "ui-ux" })).id);
  }
  const { getWorkItem } = await import("#work/work-items");
  const initiative = (await getWorkItem(root, units[0])).initiative_id;
  const session = await startAgentSession({ project: root, provider: "claude" });
  const delegar = (index, agentId = `ui-p${index}`) => createDelegation({ project: root, sessionId: session.session_id, id: units[index - 1], role: "ui-ux",
    agentId, mode: "sequential", objective: "Diseñar e implementar la pantalla de la unit." });
  const reclamar = (index, owner = `ui-p${index}`) => claimWorkItem({ project: root, id: units[index - 1], owner, role: "ui-ux", ttlSeconds: 900 });
  return { root, units, initiative, delegar, reclamar, sessionId: session.session_id };
}

const delegaciones = (payload) => (payload.launch?.units ?? []).filter((entry) => /^nilo delegation:add /.test(entry.command ?? "")).map((entry) => entry.unit);

test("CO1: el tope cuenta todos los subagentes vivos: el quinto Sonnet se rechaza nombrando a los vivos; 0 lo desactiva", async (t) => {
  const data = await proyectoLigero(t);
  for (const index of [1, 2, 3, 4]) {
    assert.equal((await data.delegar(index)).model, "sonnet", "riesgo low: un modelo ligero");
    await data.reclamar(index);
  }
  const capacity = await admissionCapacity(data.root);
  assert.deepEqual([capacity.subagents.claude.limit, capacity.subagents.claude.live.length, capacity.heavy.claude.live.length], [4, 4, 0]);
  await assert.rejects(data.delegar(5), /DELEGATION-CAPACITY: hay 4 subagentes de claude vivos y el límite es 4 \(agent_runtime\.limits\.claude\.subagents\): ui-p1 \(ui-ux de UI-P1\).*ui-p4 .*agent_runtime\.limits\.claude\.subagents/);
  assert.equal((await data.delegar(2)).model, "sonnet", "volver a delegar a un subagente vivo no suma otro");

  const sinTope = await proyectoLigero(t, { claude: { subagents: 0 } });
  for (const index of [1, 2, 3, 4, 5, 6]) { await sinTope.delegar(index); await sinTope.reclamar(index); }
  assert.equal((await admissionCapacity(sinTope.root)).subagents.claude.free, Infinity);
});

test("CO1: next corta el lote en el tope de subagentes y lo que queda espera con motivo capacity", async (t) => {
  const data = await proyectoLigero(t);
  const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
  assert.equal(delegaciones(payload).length, 4, JSON.stringify(payload.launch));
  const espera = (payload.launch.waiting ?? []).filter((entry) => entry.reason === "capacity");
  assert.equal(espera.length, 2);
  assert.match(espera[0].detail, /agent_runtime\.limits\.claude\.subagents/);
  assert.match(payload.next.do, /lote de 4 units/);
  // Con dos ya vivos, el lote propone sólo los dos que caben.
  for (const index of [1, 2]) { await data.delegar(index); await data.reclamar(index); }
  assert.equal(delegaciones(await nextAction({ project: data.root, sessionId: data.sessionId })).length, 2);
});

test("CO1: una sesión desatendida lanza como mucho unattended_batch units nuevas; 0 la deja en el tope de subagentes", async (t) => {
  const { UNATTENDED_ENV } = await import("#autonomy/machine");
  const unattended = async (data) => {
    process.env[UNATTENDED_ENV] = "1";
    try { return await nextAction({ project: data.root, sessionId: data.sessionId, scope: [data.initiative] }); } finally { delete process.env[UNATTENDED_ENV]; }
  };
  const data = await proyectoLigero(t);
  const payload = await unattended(data);
  assert.deepEqual(delegaciones(payload), data.units.slice(0, 2), "el corte va en orden del árbol");
  const espera = payload.launch.waiting.filter((entry) => entry.reason === "capacity");
  assert.deepEqual(espera.map((entry) => entry.unit), data.units.slice(2));
  assert.match(espera[0].detail, /unattended_batch/);
  assert.equal(delegaciones(await nextAction({ project: data.root, sessionId: data.sessionId })).length, 4, "atendida, sólo el tope de subagentes");

  const sinCorte = await proyectoLigero(t, { unattended_batch: 0 });
  assert.equal(delegaciones(await unattended(sinCorte)).length, 4);
});

test("RC2: sin memoria en la máquina, delegation:add rechaza otro agente y next lo deja esperando con su causa", async (t) => {
  const data = await proyecto(t);
  const free = process.env.NILO_FREE_MEMORY_MB;
  t.after(() => { process.env.NILO_FREE_MEMORY_MB = free; });
  await data.delegar("a"); await data.reclamar("a");
  process.env.NILO_FREE_MEMORY_MB = "50";
  await assert.rejects(data.delegar("b"), /DELEGATION-MEMORY: a la máquina le quedan 50 MB de memoria y Nilo deja libres \d+ .*1 subagentes de este proyecto/);
  const payload = await nextAction({ project: data.root, sessionId: data.sessionId });
  const waiting = payload.launch.waiting.filter((entry) => entry.reason === "memory");
  assert.deepEqual(waiting.map((entry) => entry.unit), [data.units.b, data.units.c, data.units.d]);
  assert.match(waiting[0].detail, /min_free_memory_mb/);
  process.env.NILO_FREE_MEMORY_MB = "65536";
  assert.ok((await data.delegar("b")).delegation_id, "en cuanto hay memoria, entra");
});
