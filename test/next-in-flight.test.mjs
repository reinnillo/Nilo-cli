import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimBlock, claimWorkItem, listClaims } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { blockOf } from "#work/blocks";
import { blockAuditState } from "#work/block-state";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { listDelegations } from "#agents/delegation-store";
import { compactNext } from "#work/next";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_UNIT, delegar } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * `next` describe todo lo que está en curso (S1, 9.0.0). Con varios developers
 * en paralelo, `next` describía la primera unit reclamada y su paso, que era el
 * trabajo del subagente: lo que avanzaban las demás no aparecía. Ahora cada unit
 * que alguien tiene o que pasó de READY está en `in_flight`, cada bloque en
 * curso en `blocks`, y el paso es del orchestrator siempre que haya algo suyo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-in-flight-${process.pid}`);

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE" };

async function proyecto(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-in-flight-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "En curso" }));
  const root = await resolveProject(created);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "f@e.invalid"); git("config", "user.name", "F"); git("add", "."); git("commit", "-m", "base");
  return root;
}

/** `bloques` bloques de `porBloque` units de código, cada una con su carpeta: nadie pisa a nadie. */
async function arbol(root, bloques, porBloque) {
  const units = [];
  for (let block = 0; block < bloques; block += 1) {
    for (let index = 0; index < porBloque; index += 1) {
      const area = `src/u${units.length}/**`;
      const tree = await readFile(join(root, ".Nilo", "work", "queue", "fixture", "initiative.json"), "utf8").then(JSON.parse, () => null);
      const phase = tree?.phases.find((entry) => entry.kind === "desarrollo");
      const placement = !phase ? { ...DESARROLLO, blockTitle: `Bloque ${block}`, blockScope: ["src/**"] }
        : index === 0 ? { phase: phase.id, blockTitle: `Bloque ${block}`, blockScope: ["src/**"] } : { phase: phase.id, block: phase.blocks.at(-1).id };
      const created = await addAuthorizedWorkItem({ project: root, initiativeId: "fixture", ...placement, goal: `Construir el helper ${units.length} de forma verificable`,
        kind: "code", risk: "medium", readSet: [area], writeSet: [area], acceptance: ["La suite termina en verde"], tests: ["node --version"],
        assignedRole: "developer", codeUnit: { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: [area], write_paths: [area] } } });
      units.push(created.id);
    }
  }
  return units;
}

const carpeta = (units, unit) => `src/u${units.indexOf(unit)}`;
/** El agente de cada unit: su id lleva `/`, que no cabe en el nombre del fichero de una delegación. */
const agente = (units, unit) => `dev-u${units.indexOf(unit)}`;

const ESTADOS = {
  libre: async () => {},
  delegada: async (root, unit, units) => { await startCodeRun({ project: root, workItemId: unit }); await delegar(root, agente(units, unit), "developer", unit); },
  reclamada: async (root, unit, units) => {
    await startCodeRun({ project: root, workItemId: unit });
    await delegar(root, agente(units, unit), "developer", unit);
    await claimWorkItem({ project: root, id: unit, owner: agente(units, unit), role: "developer" });
  },
  entregada: async (root, unit, units) => {
    await startCodeRun({ project: root, workItemId: unit });
    const claim = await claimWorkItem({ project: root, id: unit, owner: agente(units, unit), role: "developer" });
    const path = `${carpeta(units, unit)}/helper.mjs`;
    await mkdir(join(root, carpeta(units, unit)), { recursive: true });
    await writeFile(join(root, path), "export const helper = 1;\n", "utf8");
    await recordDeveloperRound({ project: root, id: unit, agentId: agente(units, unit), claimId: claim.claim_id,
      delegationId: await delegar(root, agente(units, unit), "developer", unit),
      response: { summary: `Construido el helper de ${unit}`, files_changed: [path], assumptions: [],
        direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  },
  bloqueada: async (root, unit) => { await updateWorkItem(root, unit, { status: "BLOCKED" }); },
};

/** Lo que dice el estado persistido, sin pasar por `next`: quién tiene cada unit. */
async function enCurso(root, units) {
  const claims = await listClaims(root);
  const delegations = (await listDelegations(root)).filter((entry) => entry.status === "DISPATCHED");
  const esperado = new Map();
  for (const unit of units) {
    const { item } = await getWorkItem(root, unit);
    if (item.status === "DONE") continue;
    const claim = claims.find((entry) => entry.work_item_id === unit && Date.parse(entry.expires_at) > Date.now());
    const delegation = delegations.findLast((entry) => entry.work_item_id === unit);
    if (item.status === "READY" && !claim && !delegation) continue;
    esperado.set(unit, { status: item.status, agent: claim?.owner ?? delegation?.agent_id ?? null, block: (await blockOf(root, unit))?.ref ?? null });
  }
  return esperado;
}

async function comprobar(root, units, payload, label) {
  assert.equal(payload.schema_version, "2.0.0");
  const esperado = await enCurso(root, units);
  const vistas = new Map((payload.in_flight ?? []).map((entry) => [entry.unit, entry]));
  assert.equal(vistas.size, (payload.in_flight ?? []).length, `${label}: una unit aparece dos veces en in_flight`);
  assert.deepEqual([...vistas.keys()].sort(), [...esperado.keys()].sort(), `${label}: in_flight no es lo que está en curso`);
  for (const [unit, expected] of esperado) {
    const visto = vistas.get(unit);
    assert.equal(visto.status, expected.status, `${label}: estado de ${unit}`);
    assert.equal(visto.agent ?? null, expected.agent, `${label}: agente de ${unit}`);
    assert.equal(visto.block ?? null, expected.block, `${label}: bloque de ${unit}`);
  }
  // Cada bloque con una unit en curso dice lo entregado y lo que trabaja, como su auditoría.
  const bloques = new Set([...esperado.values()].map((entry) => entry.block).filter(Boolean));
  assert.deepEqual((payload.blocks ?? []).map((entry) => entry.block).sort(), [...bloques].sort(), `${label}: bloques en curso`);
  for (const entry of payload.blocks ?? []) {
    const state = await blockAuditState(root, entry.block);
    assert.deepEqual(entry.delivered ?? [], state.awaiting, `${label}: entregadas de ${entry.block}`);
    assert.deepEqual(entry.working ?? [], state.working, `${label}: lo que trabaja ${entry.block}`);
    assert.equal(entry.ready ?? null, state.ready, `${label}: ${entry.block} listo`);
  }
  // El paso es del orchestrator siempre que haya algo suyo: un bloqueo que decidir,
  // una unit que lanzar o un bloque que auditar. Sólo si todo está con subagentes
  // el paso nombra al subagente al que se espera.
  const delOrchestrator = [...esperado.values()].some((entry) => entry.status === "BLOCKED")
    || (payload.launch?.units ?? []).some((entry) => !entry.actor) || (payload.blocks ?? []).some((entry) => entry.ready);
  if (delOrchestrator) assert.equal(payload.next.actor, undefined, `${label}: hay trabajo del orchestrator y el paso es de ${JSON.stringify(payload.next.actor)}: ${payload.next.command}`);
  else if (esperado.size) assert.ok(payload.next.actor && esperado.has(payload.active.unit_id), `${label}: todo está con subagentes y el paso no lo dice: ${JSON.stringify(payload.next)}`);
}

test("S1: con units en paralelo en estados distintos, todas aparecen en in_flight y el paso es del orchestrator", async (t) => {
  const root = await proyecto(t, "paralelo");
  const units = await arbol(root, 2, 3);
  const [a, b, c, d] = units;
  await ESTADOS.reclamada(root, a, units);
  await ESTADOS.entregada(root, b, units);
  await ESTADOS.delegada(root, c, units);

  // Lo entregado se cierra sin esperar a sus hermanas (VF2, 1.7.0), y el segundo bloque se puede lanzar a la vez.
  const cerrar = await nextAction({ project: root, observer: true });
  await comprobar(root, units, cerrar, "cerrar");
  assert.deepEqual(cerrar.in_flight.map((entry) => entry.unit), [a, b, c]);
  assert.deepEqual(cerrar.blocks, [{ block: (await blockOf(root, a)).ref, delivered: [b], working: [a, c], ready: "audit" }]);
  assert.equal(cerrar.active.unit_id, b);
  assert.match(cerrar.next.command, /^nilo code:block:accept /);
  assert.equal(cerrar.launch.units.find((entry) => !entry.actor).unit, d);

  // Cerrada, el primer bloque está entero con subagentes y el paso es lanzar el segundo.
  await updateWorkItem(root, b, { status: "DONE" });
  const lanzar = await nextAction({ project: root, observer: true });
  await comprobar(root, units, lanzar, "lanzar");
  assert.equal(lanzar.active.unit_id, d);
  assert.match(lanzar.next.do, /^Lanzar el lote de 3 units/);
  assert.equal(lanzar.next.command, "nilo next --session-id SESSION", "delegar abre el ciclo, y sin sesión no se delega");
  assert.equal(lanzar.awaiting, undefined, "awaiting sale del payload: lo dice in_flight");

  // Un bloqueo es del orchestrator aunque llegue el último en el árbol y lo demás esté con subagentes.
  const [, , , , e, f] = units;
  await ESTADOS.reclamada(root, d, units);
  await ESTADOS.reclamada(root, e, units);
  await ESTADOS.bloqueada(root, f);
  const decidir = await nextAction({ project: root, observer: true });
  await comprobar(root, units, decidir, "decidir");
  assert.equal(decidir.active.unit_id, f);
  assert.match(decidir.next.command, /^nilo decision:record --id \S+ --session-id \S+ --decision TEXT$/);
  // La salida compacta conserva lo que está en curso.
  assert.deepEqual(compactNext(decidir).in_flight.map((entry) => entry.unit), decidir.in_flight.map((entry) => entry.unit));

  // Con todo en manos de subagentes, lo único que queda es esperarlos: el paso dice a quién.
  await updateWorkItem(root, f, { status: "DONE" });
  const esperar = await nextAction({ project: root, observer: true });
  await comprobar(root, units, esperar, "esperar");
  assert.deepEqual(esperar.next.actor, { role: "developer", agent_id: agente(units, a) });
  assert.match(esperar.next.command, new RegExp(`^nilo code:run:develop --id ${a} --agent-id ${agente(units, a)} `));
});

function generador(seed) {
  let state = seed;
  return () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
}

for (const seed of [5, 17, 99, 2026]) {
  test(`S1: en un árbol generado (semilla ${seed}) todo lo que está en curso aparece y el paso es de quien toca`, async (t) => {
    const random = generador(seed);
    const root = await proyecto(t, `familia-${seed}`);
    const units = await arbol(root, 2, 3);
    const nombres = Object.keys(ESTADOS);
    for (const unit of units) await ESTADOS[nombres[Math.floor(random() * nombres.length)]](root, unit, units);
    await comprobar(root, units, await nextAction({ project: root, observer: true }), `semilla ${seed}`);
  });
}

test("S1: lo que el árbol tiene sin commitear fuera de toda reserva es del orchestrator y next lo lista", async (t) => {
  const root = await proyecto(t, "sin-unit");
  const units = await arbol(root, 1, 2);
  await ESTADOS.reclamada(root, units[0], units);
  await mkdir(join(root, carpeta(units, units[0])), { recursive: true });
  await writeFile(join(root, carpeta(units, units[0]), "dentro.mjs"), "export const dentro = 1;\n", "utf8");
  await writeFile(join(root, "suelto.md"), "lo escribió el orchestrator\n", "utf8");
  // Medido en vivo, como al cerrar el turno o con next --detail unowned (RD2, 1.6.0).
  const { unowned } = await nextAction({ project: root, liveUnowned: true });
  assert.deepEqual({ ...unowned, measured_at: undefined }, { total: 1, paths: ["suelto.md"], measured_at: undefined }, "lo de la reserva de la unit no es del orchestrator, y .Nilo/ tampoco");
  assert.ok(Number.isFinite(Date.parse(unowned.measured_at)), "dice cuándo se midió");
});

// RP1 (1.4.1): el fichero que un agente entrega a la CLI no tenía sitio. `next` daba el literal PATH, y la respuesta
// acababa en /tmp (fuera de la instalación: rechazada) o suelta en la raíz. Ahora la ruta viene en el comando de `next`
// y en el launch_prompt, dentro de `.Nilo/runtime/`, y lo que se escribe ahí no entra en el diff de la entrega.
test("RP1: los comandos de entrega traen su ruta en .Nilo/runtime, el launch_prompt la nombra y no entra en el diff", async (t) => {
  const cycle = await import("./support/code-cycle.mjs");
  const { codeRunStep } = await import("#work/code-run-step");
  const { blockDeliveryPath, unitDeliveryPath } = await import("#execution/delivery-input");
  const { readCodeRun } = await import("#execution/code-run");
  const { listExternalRuns } = await import("#agents/external-runs");
  const { providerStatePath } = await import("#agents/external-providers");
  const { writeJsonAtomic } = await import("#core/json");
  const { createDelegation, startAgentSession } = await import("./support/simulated-delegation.mjs");
  const parent = await mkdtemp(join(tmpdir(), "nilo-entrega-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Riesgo alto: el bloque lo juzga un auditor, no la aceptación de la sesión.
  const root = await cycle.proyecto(parent, "entrega", { risk: "high" });
  const { UNIT } = cycle;
  await startCodeRun({ project: root, workItemId: UNIT });
  // Ninguna CLI tiene sesión: la entrega no lanza a su auditor (VF5, 1.7.0) y la prueba no arranca una de verdad.
  for (const provider of ["claude", "codex"]) {
    await writeJsonAtomic(providerStatePath(root, provider), { provider, account: "default", pause: null, installed: true, version: "9.9.9", logged_in: false,
      observed_at: new Date().toISOString() });
  }
  const session = await startAgentSession({ project: root, provider: "claude", workItemId: UNIT });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-rp1", role: "developer", ttlSeconds: 900 });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: UNIT, role: "developer", agentId: "dev-rp1",
    objective: "Implementar el helper" });
  const response = unitDeliveryPath(UNIT, "response", 1);
  assert.equal(response, `.Nilo/runtime/code-runs/${UNIT}/response-r1.json`);
  assert.ok(delegation.launch_prompt.includes(`Entrega en \`${response}\``), delegation.launch_prompt);
  const item = (await getWorkItem(root, UNIT)).item;
  const develop = codeRunStep(await readCodeRun(root, UNIT), UNIT, { ...claim, expired: false }, item);
  assert.ok(develop.command.endsWith(`--response ${response}`), develop.command);
  assert.doesNotMatch(develop.command, /\bPATH\b/);

  // La CLI acepta esa ruta, y ni la respuesta ni su carpeta aparecen en el diff de la entrega.
  await writeFile(join(root, "src", "entrega.mjs"), "export const entrega = 1;\n", "utf8");
  await mkdir(join(root, ...response.split("/").slice(0, -1)), { recursive: true });
  await writeFile(join(root, ...response.split("/")), JSON.stringify({ summary: "Implementado el helper en src/entrega.mjs",
    files_changed: ["src/entrega.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] }), "utf8");
  const delivered = execFileSync(process.execPath, [join(import.meta.dirname, "..", "bin", "nilo.mjs"), "code:run:develop", "--id", UNIT, "--agent-id", "dev-rp1",
    "--claim-id", claim.claim_id, "--delegation-id", delegation.delegation_id, "--response", response], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // Su prueba corre antes de llamar al auditor (JU2, 1.8.4), en su propio proceso: se espera a que acabe.
  const { blockRunStatus } = await import("#execution/block-run");
  const checked = await blockRunStatus({ project: root, runId: JSON.parse(delivered).block_run.check.run_id, wait: true, timeoutMs: 120_000, pollMs: 200 });
  assert.equal(checked.status, "COMPLETED", checked.error);
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
  assert.doesNotMatch(status, /code-runs/);
  assert.match(status, /src\/entrega\.mjs/);
  assert.equal((await readCodeRun(root, UNIT)).state, "AUDITING");
  assert.deepEqual(await listExternalRuns(root), [], "no arrancó ninguna CLI");

  // El debugger de la unit, en la ronda de su run; el auditor y el debugger del bloque, junto a su registro.
  const debug = codeRunStep({ state: "DEBUGGING", round: 2, max_rounds: 2, transitions: [{ event: "open-debug", from: "ESCALATED" }] }, UNIT,
    { role: "debugger", owner: "dbg-rp1", claim_id: "c", expired: false }, item);
  assert.match(debug.command, new RegExp(`--diagnosis \.Nilo/runtime/code-runs/${UNIT}/diagnosis-r2\.json `));
  const block = (await blockOf(root, UNIT)).ref;
  await claimBlock({ project: root, block, owner: "aud-rp1", role: "auditor", ttlSeconds: 900 });
  const checks = blockDeliveryPath(block, "check-results");
  assert.equal(checks, `.Nilo/runtime/block-audits/${block}/check-results.json`);
  assert.ok(JSON.stringify(await nextAction({ project: root, observer: true })).includes(`--check-results ${checks}`));
  const auditor = await createDelegation({ project: root, sessionId: session.session_id, block, role: "auditor", agentId: "aud-rp1",
    objective: "Auditar el bloque" });
  assert.ok(auditor.launch_prompt.includes(`Entrega en \`${checks}\``), auditor.launch_prompt);
});
