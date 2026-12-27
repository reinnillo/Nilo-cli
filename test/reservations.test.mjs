import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { openDebuggingTask, recordDebuggerRound, recordDeveloperRound, startCodeRun, tryAcceptance } from "#execution/code-run";
import { bindClaim, claimBlock, claimHook, claimWorkItem, listClaims, recoverClaims, releaseAgentClaims, releaseClaim, resumeClaim } from "#work/claims";
import { credentialsHook } from "#agents/caller-identity";
import { listDelegations } from "#agents/delegation-store";
import { toolDecision } from "#agents/tool-policy";
import { getWorkItem } from "#work/work-items";
import { blockOf } from "#work/blocks";
import { liveReservations, readExtensions, reservationCovers, writeDecision } from "#work/reservations";
import { roleBrief } from "#agents/briefs";
import { candidateChanges, uncommittedCandidatePaths } from "#quality/candidate-plan";
import { readUnitCodeRun } from "#work/candidate";
import { CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, UNIT, auditarBloque, delegar, ejecuta, gitIn, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Reservas (9.0.0).
 *
 * L1: el write-set es una reserva, no una jaula. Quien trabaja una unit escribe
 * en su reserva y, fuera de toda reserva viva, la extiende; lo reservado por
 * otra unit se deniega con su dueño. El gate sabe quién escribe por el
 * `agent_id` del hook, ligado al claim que el subagente tomó.
 *
 * L2: lo que cambió una unit es lo que cubre su reserva —su write-set y sus
 * extensiones— frente a la base de su candidato. Lo de fuera es de otro, sin
 * medirlo: ni la foto del árbol por ronda, ni los escritores en curso, ni las
 * entregas ajenas por contenido (#64, #65, #71, #84).
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-reservations-${process.pid}`);

const HERMANA = "UNIT-HERMANA";
const LIBRE = "UNIT-LIBRE";

async function escribirRutas(root, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
}

function unidad(id, area, extra = {}) {
  return { project: null, id, goal: `Unit ${id} que trabaja ${area}`, kind: "code", readSet: [`${area}/**`], writeSet: [`${area}/**`],
    acceptance: [PASS_CHECK.check], tests: ["node --version"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: [`${area}/**`], write_paths: [`${area}/**`], max_files_changed: 10, ...extra } } };
}

/**
 * Proyecto con la unit (`src/**`) y una hermana de código (`web/**`, con
 * `web/secreto.jsx` prohibido), las dos con su run abierto y su developer, y
 * una tercera (`lib/**`) lista y sin reclamar.
 */
async function enParalelo(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reservations-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  await addAuthorizedWorkItem({ ...unidad(HERMANA, "web", { forbidden_paths: ["web/secreto.jsx"] }), project: root });
  await addAuthorizedWorkItem({ ...unidad(LIBRE, "lib"), project: root });
  await escribirRutas(root, { "docs/existente.md": "# en la base\n" });
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-m", "hermanas planificadas"]);
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  const claims = {};
  for (const [id, owner] of [[UNIT, "dev-unit"], [HERMANA, "dev-hermana"]]) {
    await startCodeRun({ project: root, workItemId: id });
    claims[id] = await claimWorkItem({ project: root, id, owner, role: "developer", ttlSeconds: 900 });
  }
  return { root, base, claims };
}

async function entregar(root, claims, id, extensions = undefined, filesChanged = []) {
  const claim = claims[id];
  const run = await recordDeveloperRound({ project: root, id, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer", id),
    response: { summary: `Entrega de ${id} con su parte del cambio`, files_changed: filesChanged, assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }], ...(extensions ? { extensions } : {}) } });
  return run.rounds.at(-1).developer;
}

/** Lo que hace el hook PostToolUse de Bash cuando el subagente `agentId` acaba de correr `nilo claim`. */
function ligar(root, claim, agentId, command = `nilo claim --id ${claim.work_item_id} --owner ${claim.owner} --role developer`) {
  return claimHook({ project: root, input: { hook_event_name: "PostToolUse", agent_id: agentId, cwd: root, tool_input: { command },
    tool_response: { stdout: JSON.stringify({ claim_id: claim.claim_id, work_item_id: claim.work_item_id }), stderr: "" } } });
}

/** Lo que hace el hook PreToolUse de escritura: el veredicto y, si extiende, su registro. */
const escribe = (root, path, agentId = null) => writeDecision(root, path, { agentId, record: true });

const commitear = (root, paths, message) => { gitIn(root, ["add", "--", ...paths]); gitIn(root, ["commit", "-m", message]); };

// L1 — la invariante de las reservas, sobre secuencias de escrituras generadas.

const AGENTES = { "ag-unit": UNIT, "ag-hermana": HERMANA, "ag-suelto": null, orchestrator: null };
const RUTAS = ["src/a.mjs", "web/b.jsx", "web/secreto.jsx", "lib/c.mjs", "docs/d.md", "docs/e.md", "README.md", "src/f.mjs"];

/** Todas las parejas (agente, ruta) en un orden pseudoaleatorio fijado por `seed`. */
function secuencia(seed) {
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const pairs = Object.keys(AGENTES).flatMap((agent) => RUTAS.map((path) => [agent, path]));
  for (let index = pairs.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [pairs[index], pairs[other]] = [pairs[other], pairs[index]];
  }
  return pairs;
}

for (const seed of [7, 2026]) {
  test(`L1: en cualquier orden de escrituras (semilla ${seed}), ninguna ruta es escribible por dos units vivas`, async (t) => {
    const { root, claims } = await enParalelo(t, `invariante-${seed}`);
    await ligar(root, claims[UNIT], "ag-unit");
    await ligar(root, claims[HERMANA], "ag-hermana");
    const dueñoDe = async (path) => (await liveReservations(root)).filter((entry) => reservationCovers(entry, path)).map((entry) => entry.unit_id);
    for (const [agent, path] of secuencia(seed)) {
      const antes = await dueñoDe(path);
      const unidadPropia = AGENTES[agent];
      const veredicto = await escribe(root, path, agent === "orchestrator" ? null : agent);
      const contexto = `${agent} escribe ${path} con ${antes.join(", ") || "nadie"} como dueño`;
      if (path === "web/secreto.jsx" && unidadPropia === HERMANA) {
        assert.equal(veredicto.decision, "deny", `${contexto}: forbidden_paths de su contrato`);
      } else if (antes.length && antes[0] !== unidadPropia) {
        assert.equal(veredicto.decision, "deny", contexto);
        assert.match(veredicto.reason, new RegExp(`reserva de ${antes[0]}`), `${contexto}: el motivo nombra al dueño`);
      } else {
        assert.equal(veredicto.decision, "allow", contexto);
        assert.equal(Boolean(veredicto.extension), !antes.length && Boolean(unidadPropia), `${contexto}: sólo quien trabaja una unit extiende`);
      }
      const despues = await dueñoDe(path);
      assert.ok(despues.length <= 1, `${contexto}: la ruta quedó en dos reservas (${despues.join(", ")})`);
      if (veredicto.extension) assert.deepEqual(despues, [unidadPropia], `${contexto}: la ruta pasa a su reserva`);
    }
    // La unit sin reclamar no reserva nada: su write-set no es de nadie todavía.
    assert.equal((await liveReservations(root)).some((entry) => entry.unit_id === LIBRE), false);
  });
}

test("L2 (11.0.0): el gate deniega toda escritura fuera del proyecto, a cualquier agente, y no la suma a ninguna reserva", async (t) => {
  const { root, claims } = await enParalelo(t, "fuera");
  await ligar(root, claims[UNIT], "ag-unit");
  const hermano = join(dirname(root), "otro-servicio");
  await mkdir(hermano, { recursive: true });
  const formas = ["../otro-servicio/x.mjs", "src/../../otro-servicio/x.mjs", "..", join(hermano, "x.mjs"),
    join(hermano, "x.mjs").replaceAll("\\", "/"), `${root}-copia/x.mjs`];
  const reservas = async () => JSON.stringify(await liveReservations(root));
  const antes = await reservas();
  for (const agente of ["ag-unit", "ag-suelto", null]) {
    for (const forma of formas) {
      const veredicto = await escribe(root, forma, agente);
      assert.equal(veredicto.decision, "deny", `${agente} escribe ${forma}`);
      assert.match(veredicto.reason, /^WRITE-OUTSIDE-PROJECT: .*una unit sólo escribe/, `${agente} escribe ${forma}`);
      assert.equal(veredicto.extension, undefined);
    }
  }
  assert.equal(await reservas(), antes, "ninguna reserva creció");
  assert.deepEqual(await readExtensions(root, UNIT), []);
  // La ruta absoluta del propio repo es una ruta del proyecto: decide su reserva, como la relativa.
  const propia = await escribe(root, join(root, "src", "a.mjs"), "ag-unit");
  assert.deepEqual([propia.decision, propia.unit, propia.extension], ["allow", UNIT, undefined]);
  const ajena = await escribe(root, join(root, "web", "b.jsx"), "ag-unit");
  assert.equal(ajena.decision, "deny");
  assert.match(ajena.reason, /reserva de UNIT-HERMANA/);
  assert.equal((await escribe(root, "./src/../src/a.mjs", "ag-unit")).unit, UNIT);
});

test("L1: una unit entregada conserva su reserva sin claim, y ni el gate ni un claim nuevo la pisan", async (t) => {
  const { root, claims } = await enParalelo(t, "entregada");
  await ligar(root, claims[HERMANA], "ag-hermana");
  assert.equal((await escribe(root, "docs/d.md", "ag-hermana")).extension, true);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n" });
  await entregar(root, claims, UNIT);
  const reservas = await liveReservations(root);
  const entregada = reservas.find((entry) => entry.unit_id === UNIT);
  assert.equal(entregada.holder, null, "code:run:develop soltó el claim del developer");
  assert.equal(entregada.status, "AWAITING_AUDIT");
  const pisada = await escribe(root, "src/vista.mjs");
  assert.equal(pisada.decision, "deny");
  assert.match(pisada.reason, /reserva de UNIT-DONE \(nadie ahora: está AWAITING_AUDIT/);
  // El auditor no escribe: toma el bloque de la unit entregada sin chocar con nada (U1, 9.0.0).
  await claimBlock({ project: root, block: (await blockOf(root, UNIT)).ref, owner: "aud-unit", role: "auditor", ttlSeconds: 900 });
  // Una unit de otro bloque cuyo write-set pisa la reserva viva, o una extensión de otra, espera. Una
  // hermana de su bloque construiría sobre la entrega (21.1.0, #90: block-dependencies.test.mjs).
  const suyo = await blockOf(root, UNIT);
  await addAuthorizedWorkItem({ ...unidad("UNIT-SOLAPA", "src"), project: root, initiativeId: suyo.initiative_id,
    phase: suyo.path.split("/")[0], blockTitle: "Otro bloque sobre src", blockScope: ["src/**"] });
  assert.notEqual((await blockOf(root, "UNIT-SOLAPA")).ref, suyo.ref);
  await assert.rejects(() => claimWorkItem({ project: root, id: "UNIT-SOLAPA", owner: "dev-solapa", role: "developer", ttlSeconds: 900 }),
    /RESERVATION-CONFLICT: el write-set de UNIT-SOLAPA pisa la reserva viva de UNIT-DONE/);
  await addAuthorizedWorkItem({ ...unidad("UNIT-DOCS", "docs"), project: root });
  await assert.rejects(() => claimWorkItem({ project: root, id: "UNIT-DOCS", owner: "dev-docs", role: "developer", ttlSeconds: 900 }),
    /RESERVATION-CONFLICT: el write-set de UNIT-DOCS pisa la reserva viva de UNIT-HERMANA/);
});

test("L1: el hook liga el claim sólo cuando un subagente acaba de correr nilo claim (o claim:planning, S2), y no lo reata a otro", async (t) => {
  const { root, claims } = await enParalelo(t, "ligue");
  const sinLigar = { bound: [] };
  assert.deepEqual(await ligar(root, claims[UNIT], "ag-unit", "git status"), sinLigar);
  assert.deepEqual(await ligar(root, claims[UNIT], "ag-unit", "nilo claims --project ."), sinLigar, "otro comando que empieza por claim no liga");
  assert.deepEqual(await claimHook({ project: root, input: { hook_event_name: "PostToolUse", cwd: root,
    tool_input: { command: `nilo claim --id ${UNIT} --owner dev-unit --role developer` },
    tool_response: { stdout: JSON.stringify({ claim_id: claims[UNIT].claim_id }) } } }), sinLigar, "sin agent_id es el orchestrator");
  assert.deepEqual((await ligar(root, claims[UNIT], "ag-unit", `node C:/x/bin/nilo.mjs claim --id ${UNIT} --owner dev-unit --role developer`)).bound, [UNIT]);
  assert.deepEqual((await bindClaim({ project: root, claimId: claims[UNIT].claim_id, agentId: "ag-otro" })).bound, []);
  assert.equal((await liveReservations(root)).find((entry) => entry.unit_id === UNIT).holder.agent_id, "ag-unit");
  // Sin ligue, el subagente escribe como el orchestrator: fuera de las reservas vivas y sin extender.
  const suelto = await escribe(root, "docs/d.md", "ag-hermana");
  assert.equal(suelto.decision, "allow");
  assert.equal(suelto.extension, undefined);
});

// L3 — reservas sin heartbeat: SubagentStop suelta lo que el subagente no entregó.

for (const entrega of [false, true]) {
  test(`L3: SubagentStop ${entrega ? "tras entregar deja la reserva viva hasta la auditoría" : "sin entregar suelta la reserva y la unit vuelve a READY"}`, async (t) => {
    const { root, claims } = await enParalelo(t, `subagent-stop-${entrega}`);
    await ligar(root, claims[UNIT], "ag-unit");
    await ligar(root, claims[HERMANA], "ag-hermana");
    assert.equal((await escribe(root, "docs/d.md", "ag-unit")).extension, true);
    await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/d.md": "# nota\n" });
    if (entrega) await entregar(root, claims, UNIT, [{ path: "docs/d.md", reason: "La vista necesita su nota de diseño" }]);

    const soltado = await releaseAgentClaims({ project: root, agentId: "ag-unit" });
    assert.deepEqual(soltado.released, entrega ? [] : [UNIT], "lo entregado ya soltó su claim al registrarse");
    const reserva = (await liveReservations(root)).find((entry) => entry.unit_id === UNIT);
    const { item } = await getWorkItem(root, UNIT);
    if (entrega) {
      assert.equal(item.status, "AWAITING_AUDIT");
      assert.deepEqual(reserva.patterns, ["src/**", "docs/d.md"], "la reserva, con su extensión, espera a la auditoría");
      assert.equal((await escribe(root, "docs/d.md")).decision, "deny");
    } else {
      assert.equal(item.status, "READY");
      assert.equal(reserva, undefined);
      assert.deepEqual(await readExtensions(root, UNIT), [], "sin entrega, sus extensiones no vuelven al reclamarla");
      assert.equal((await escribe(root, "docs/d.md")).decision, "allow");
    }
    // El otro subagente sigue con lo suyo.
    assert.ok((await liveReservations(root)).some((entry) => entry.unit_id === HERMANA && entry.holder?.agent_id === "ag-hermana"));
  });
}

/** El agente sumó `docs/d.md`, escribió su parte y paró: hay una prueba larga en marcha o la sesión le va a escribir. */
async function enPausa(t, name) {
  const { root, claims } = await enParalelo(t, name);
  await ligar(root, claims[UNIT], "ag-unit");
  assert.equal((await escribe(root, "docs/d.md", "ag-unit")).extension, true);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/d.md": "# nota\n" });
  const delegationId = await delegar(root, "dev-unit", "developer", UNIT);
  assert.deepEqual((await releaseAgentClaims({ project: root, agentId: "ag-unit" })).released, [UNIT]);
  assert.equal((await getWorkItem(root, UNIT)).item.status, "READY", "si de verdad terminó, la unit queda libre");
  return { root, claims, delegationId };
}
const vivo = async (root) => (await listClaims(root)).find((claim) => claim.work_item_id === UNIT) ?? null;
const suEscritura = (root, agentId) => toolDecision(root, { tool_name: "Write", tool_input: { file_path: join(root, "src", "vista.mjs"), content: "x" }, agent_id: agentId, cwd: root }, { env: {} });
const suOrden = (root, agentId) => credentialsHook({ project: root, env: {}, accepts: () => ["--id", "--agent-id", "--claim-id", "--delegation-id"],
  input: { hook_event_name: "PreToolUse", tool_name: "Bash", agent_id: agentId, session_id: "S", cwd: root, tool_input: { command: `nilo code:run:try --id ${UNIT}` } } });

for (const [caso, sigue] of [["escribe un fichero", (root) => suEscritura(root, "ag-unit")], ["corre una orden de Nilo", (root) => suOrden(root, "ag-unit")],
  ["entrega con su credencial", null]]) {
  test(`DG2: un agente que paró y sigue recupera su tarea y sus rutas cuando ${caso}`, async (t) => {
    const { root, claims, delegationId } = await enPausa(t, "sigue");
    if (sigue) {
      await sigue(root);
      const claim = await vivo(root);
      assert.deepEqual([claim?.claim_id, claim?.owner, claim?.agent_id], [claims[UNIT].claim_id, "dev-unit", "ag-unit"]);
      assert.deepEqual((await liveReservations(root)).find((entry) => entry.unit_id === UNIT).patterns, ["src/**", "docs/d.md"]);
      const { item } = await getWorkItem(root, UNIT);
      assert.equal(item.status, "IN_PROGRESS");
      assert.equal((await listDelegations(root)).find((entry) => entry.delegation_id === delegationId).agent_ended_at ?? null, null);
    }
    const run = await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-unit", claimId: claims[UNIT].claim_id, delegationId,
      response: { summary: "Entrega después de la pausa", files_changed: [], assumptions: [], extensions: [{ path: "docs/d.md", reason: "La vista necesita su nota" }],
        direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
    assert.equal(run.state, "AUDITING");
    assert.deepEqual(run.rounds.at(-1).developer.diff.changed_paths, ["docs/d.md", "src/vista.mjs"]);
  });
}

test("DG2: lo recupera sólo él, y si otro la tomó o su ruta tiene dueño, se le dice", async (t) => {
  const { root, claims, delegationId } = await enPausa(t, "ajeno");
  await suEscritura(root, "ag-otro");
  await suOrden(root, "ag-otro");
  assert.deepEqual((await resumeClaim({ project: root, claimId: claims[UNIT].claim_id, owner: "dev-otro" })).resumed, []);
  assert.equal(await vivo(root), null);
  const prueba = () => tryAcceptance({ project: root, id: UNIT, agentId: "dev-unit", claimId: claims[UNIT].claim_id, delegationId, runCommand: ejecuta() });
  // Otra unit se quedó con la ruta que había sumado: no se la quita.
  await ligar(root, claims[HERMANA], "ag-hermana");
  assert.equal((await escribe(root, "docs/d.md", "ag-hermana")).extension, true);
  await assert.rejects(prueba, new RegExp(`CODE-RUN-ACTOR-CLAIM-INACTIVE.*${HERMANA}`));
  assert.equal(await vivo(root), null);
  // La toma otro agente: el primero no la recupera, tampoco cuando el otro la suelta.
  const nuevo = await claimWorkItem({ project: root, id: UNIT, owner: "dev-dos", role: "developer", ttlSeconds: 900 });
  await assert.rejects(prueba, /CODE-RUN-ACTOR-CLAIM-MISMATCH: .* la tiene ahora dev-dos \(developer\)/);
  await releaseClaim({ project: root, id: UNIT, claimId: nuevo.claim_id, owner: "dev-dos" });
  await assert.rejects(prueba, (error) => error.message.includes(`nilo claim --id ${UNIT} --owner dev-unit --role developer`) && !error.message.includes("code:run:recover"));
  await suEscritura(root, "ag-unit");
  assert.equal(await vivo(root), null);
  // La orden que da el error funciona.
  const suyo = await claimWorkItem({ project: root, id: UNIT, owner: "dev-unit", role: "developer", ttlSeconds: 900 });
  assert.equal((await vivo(root)).claim_id, suyo.claim_id);
});

test("DG2: sólo una pausa se recupera; lo que se soltó a propósito, no", async (t) => {
  const { root, claims } = await enParalelo(t, "a-proposito");
  await ligar(root, claims[UNIT], "ag-unit");
  await releaseClaim({ project: root, id: UNIT, claimId: claims[UNIT].claim_id, owner: "dev-unit" });
  await suEscritura(root, "ag-unit");
  assert.equal(await vivo(root), null);
});

test("L3: un claim vencido sin entrega apaga la reserva y borra sus extensiones; el TTL es sólo la red", async (t) => {
  const { root, claims } = await enParalelo(t, "vencido");
  await ligar(root, claims[UNIT], "ag-unit");
  assert.equal((await escribe(root, "docs/d.md", "ag-unit")).extension, true);
  const file = join(root, ".Nilo", "runtime", "claims", `${UNIT}.json`);
  await writeFile(file, JSON.stringify({ ...claims[UNIT], agent_id: "ag-unit", expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
  await recoverClaims(root);
  assert.equal((await getWorkItem(root, UNIT)).item.status, "READY");
  assert.deepEqual(await readExtensions(root, UNIT), []);
  assert.equal((await liveReservations(root)).some((entry) => entry.unit_id === UNIT), false);
});

// L2 — lo que cambió una unit es lo que cubre su reserva.

// La invariante: para cada forma en que la hermana y un tercero dejan sus rutas
// (sin commitear, commiteadas o entregadas) y cada forma en que la unit deja las
// suyas, la entrega de la unit es exactamente lo suyo.
for (const hermana of ["sucio", "commiteado", "entregado"]) {
  for (const propia of ["sucio", "commiteado"]) {
    test(`L2: con la hermana ${hermana} y lo propio ${propia}, la entrega es sólo lo que cubre la reserva`, async (t) => {
      const { root, base, claims } = await enParalelo(t, `paralelo-${hermana}-${propia}`);
      await escribirRutas(root, { "web/pantalla.jsx": "export const p = 1;\n", "web/estilo.css": "a {}\n" });
      if (hermana === "commiteado") commitear(root, ["web"], "la hermana commitea la web");
      if (hermana === "entregado") await entregar(root, claims, HERMANA);
      // Un tercero sin unit (el propietario, el orchestrator) toca lo suyo.
      await escribirRutas(root, { "NOTAS.md": "notas\n", "docs/existente.md": "# editado por otro\n" });
      await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "src/base.mjs": "export const base = 2;\n" });
      if (propia === "commiteado") commitear(root, ["src"], "la unit commitea lo suyo");

      const entrega = await entregar(root, claims, UNIT);
      assert.deepEqual(entrega.diff.changed_paths, ["src/base.mjs", "src/vista.mjs"]);
      assert.deepEqual(entrega.scope_paths, ["src/base.mjs", "src/vista.mjs"]);
      assert.equal(entrega.diff.base, base, "desde la base del candidato");
      assert.equal(entrega.diff.mode, propia === "commiteado" ? "commit-range" : "working-tree", "lo de la hermana no cambia cómo entrega la unit");
      assert.equal(entrega.scope_verification.ok, true);
      assert.equal(entrega.scope_foreign, undefined);
      // El commit del bloque toma de cada unit sólo lo suyo sin commitear.
      assert.deepEqual(await uncommittedCandidatePaths(root, UNIT, await readUnitCodeRun(root, UNIT)),
        propia === "sucio" ? ["src/base.mjs", "src/vista.mjs"] : []);
      assert.deepEqual(await uncommittedCandidatePaths(root, HERMANA, await readUnitCodeRun(root, HERMANA)),
        hermana === "commiteado" ? [] : ["web/estilo.css", "web/pantalla.jsx"]);
    });
  }
}

test("L2: devolver una ruta a su contenido en la base la saca del candidato, commiteada o no (#65)", async (t) => {
  const { root, claims } = await enParalelo(t, "devolver-a-la-base");
  await escribirRutas(root, { "src/base.mjs": "export const base = 2;\n", "src/vista.mjs": "export const vista = 1;\n" });
  commitear(root, ["src"], "ronda 1");
  assert.deepEqual((await entregar(root, claims, UNIT)).diff.changed_paths, ["src/base.mjs", "src/vista.mjs"]);
  // La auditoría del bloque de la unit la reprueba y suelta su claim (U1, 9.0.0).
  await auditarBloque(root, { owner: "aud-unit", checks: [FAIL_CHECK], runCommand: ejecuta({ exitCode: 1 }) });
  claims[UNIT] = await claimWorkItem({ project: root, id: UNIT, owner: "dev-unit", role: "developer", ttlSeconds: 900 });
  await escribirRutas(root, { "src/base.mjs": "export const base = 1;\n" });
  assert.deepEqual((await entregar(root, claims, UNIT)).diff.changed_paths, ["src/vista.mjs"]);
});

test("L1/L2: una extensión es de la unit, el alcance se verifica contra la reserva entera y la entrega dice por qué", async (t) => {
  const { root, claims } = await enParalelo(t, "extension");
  await ligar(root, claims[UNIT], "ag-unit");
  assert.equal((await escribe(root, "docs/existente.md", "ag-unit")).extension, true);
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/existente.md": "# la unit lo necesitaba\n",
    "docs/otra.md": "# sin reservar\n" });
  await assert.rejects(() => entregar(root, claims, UNIT), /CODE-DELIVERY-EXTENSION-REASON-REQUIRED: .*docs\/existente\.md/);
  const motivo = "La vista se documenta en la guía existente del módulo";
  const entrega = await entregar(root, claims, UNIT, [{ path: "docs/existente.md", reason: motivo }]);
  assert.deepEqual(entrega.diff.changed_paths, ["docs/existente.md", "src/vista.mjs"]);
  assert.equal(entrega.scope_verification.ok, true, "una extensión no es una ruta fuera de alcance");
  assert.deepEqual(entrega.extensions, [{ path: "docs/existente.md", reason: motivo }]);
  const brief = await roleBrief({ project: root, role: "auditor", id: UNIT });
  assert.deepEqual(brief.extensions, [{ path: "docs/existente.md", reason: motivo }], "el auditor juzga cada extensión con su motivo");
  const changes = await candidateChanges(root, UNIT);
  assert.deepEqual(changes.extensions, [{ path: "docs/existente.md", reason: motivo }]);
  assert.deepEqual(changes.candidate, [{ path: "docs/existente.md", in_scope: false }, { path: "src/vista.mjs", in_scope: true }]);
  assert.ok(changes.undelivered.some((entry) => entry.path === "docs/otra.md" && !entry.in_scope));
});

test("AM1: lo cambiado desde la terminal que la entrega declara se mide, se prueba y se guarda con ella", async (t) => {
  const { root, claims } = await enParalelo(t, "declarado");
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/existente.md": "# desde la terminal\n", "docs/nueva.md": "# creada\n",
    "docs/de-otro.md": "# nadie la declara\n" });
  const motivo = "La vista se documenta en la guía existente del módulo";
  // Nombrarla sólo en files_changed es decir que se cambió: falta el motivo, no se pierde.
  await assert.rejects(entregar(root, claims, UNIT, undefined, ["src/vista.mjs", "docs/existente.md"]), /CODE-DELIVERY-EXTENSION-REASON-REQUIRED: .*docs\/existente\.md/);
  const entrega = await entregar(root, claims, UNIT, ["docs/existente.md", "docs/nueva.md", "README.md"].map((path) => ({ path, reason: motivo })));
  assert.deepEqual(entrega.diff.changed_paths, ["docs/existente.md", "docs/nueva.md", "src/vista.mjs"]);
  assert.deepEqual(entrega.extensions.map((entry) => entry.path), ["docs/existente.md", "docs/nueva.md"]);
  assert.deepEqual(entrega.declared_unchanged, ["README.md"], "lo que no cambió no es un error: se ignora y se dice");
  assert.equal(entrega.scope_verification.ok, true);

  let probado = null;
  await auditarBloque(root, { owner: "aud-unit", runCommand: async ({ tree }) => {
    probado ??= tree && existsSync(join(tree, "docs/nueva.md"));
    return { exit_code: 0, stdout: "ok", stderr: "" };
  } });
  assert.equal(probado, true, "el árbol donde se prueba la trae");
  const guardado = gitIn(root, ["show", "--name-only", "--format=", "HEAD"]).split("\n").sort();
  assert.deepEqual(guardado, ["docs/existente.md", "docs/nueva.md", "src/vista.mjs"]);
});

for (const [nombre, path, motivo] of [
  ["lo reservado por otra tarea", "web/b.jsx", /web\/b\.jsx está en la reserva de UNIT-HERMANA/],
  ["lo que protege al anfitrión", ".claude/settings.json", /AGENT-PROTECTION/],
]) {
  test(`AM1: ${nombre} se rechaza al entregar, sin escribir nada`, async (t) => {
    const { root, claims } = await enParalelo(t, "rechazado");
    await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/existente.md": "# cambiada\n", [path]: "{}\n" });
    const extensions = ["docs/existente.md", path].map((entry) => ({ path: entry, reason: "Lo cambié desde la terminal" }));
    await assert.rejects(entregar(root, claims, UNIT, extensions), (error) => {
      assert.match(error.message, /CODE-DELIVERY-PATH-REFUSED/);
      assert.match(error.message, motivo);
      return true;
    });
    assert.deepEqual(await readExtensions(root, UNIT), [], "ni siquiera lo que sí cabía");
    assert.equal((await readUnitCodeRun(root, UNIT)).state, "DEVELOPING");
  });
}

test("AM1: lo prohibido por su contrato se rechaza aunque lo cambie la terminal", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reservations-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "prohibido");
  await addAuthorizedWorkItem({ ...unidad(LIBRE, "lib", { forbidden_paths: ["docs/**"] }), project: root });
  await startCodeRun({ project: root, workItemId: LIBRE });
  const claims = { [LIBRE]: await claimWorkItem({ project: root, id: LIBRE, owner: "dev-libre", role: "developer", ttlSeconds: 900 }) };
  await escribirRutas(root, { "lib/c.mjs": "export {};\n", "docs/d.md": "# no\n" });
  await assert.rejects(entregar(root, claims, LIBRE, [{ path: "docs/d.md", reason: "Lo cambié desde la terminal" }]), /CODE-DELIVERY-PATH-REFUSED[\s\S]*forbidden_paths/);
  assert.deepEqual(await readExtensions(root, LIBRE), []);
});

test("AM1: lo que declara el debugger entra igual en su entrega", async (t) => {
  const { root } = await enParalelo(t, "debugger");
  await releaseClaim({ project: root, id: UNIT, claimId: (await listClaims(root)).find((claim) => claim.work_item_id === UNIT).claim_id, owner: "dev-unit" });
  await openDebuggingTask({ project: root, id: UNIT, reason: "La vista falla y no se sabe por qué" });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dbg-a", role: "debugger", ttlSeconds: 900 });
  await escribirRutas(root, { "docs/existente.md": "# corregida\n" });
  const run = await recordDebuggerRound({ project: root, id: UNIT, agentId: "dbg-a", claimId: claim.claim_id, delegationId: await delegar(root, "dbg-a", "debugger", UNIT),
    diagnosis: { ...DIAGNOSIS, extensions: [{ path: "docs/existente.md", reason: "La causa estaba en la guía" }] }, outcome: "DEVELOPING" });
  assert.deepEqual(run.debug_rounds.at(-1).extensions.map((entry) => entry.path), ["docs/existente.md"]);
});

test("R3 (20.1.0): lo que la reserva ya tenía sin trackear al abrir el run no es de la entrega si sigue igual; editarlo o borrarlo sí", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reservations-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "sin-trackear");
  // Sin trackear antes del run: nadie de la unit los creó.
  await escribirRutas(root, { "src/previo-intacto.mjs": "export const a = 1;\n", "src/previo-editado.mjs": "export const b = 1;\n",
    "src/previo-borrado.mjs": "export const c = 1;\n", "docs/fuera.md": "# fuera de la reserva\n" });
  const run = await startCodeRun({ project: root, workItemId: UNIT });
  assert.deepEqual(Object.keys(run.untracked_base), ["src/previo-borrado.mjs", "src/previo-editado.mjs", "src/previo-intacto.mjs"],
    "sólo lo que cubre la reserva, con su hash");
  const claims = { [UNIT]: await claimWorkItem({ project: root, id: UNIT, owner: "dev-unit", role: "developer", ttlSeconds: 900 }) };
  await escribirRutas(root, { "src/previo-editado.mjs": "export const b = 2;\n", "src/nuevo.mjs": "export const d = 1;\n" });
  await rm(join(root, "src/previo-borrado.mjs"));

  const delivered = await entregar(root, claims, UNIT);
  assert.deepEqual(delivered.diff.changed_paths, ["src/nuevo.mjs", "src/previo-borrado.mjs", "src/previo-editado.mjs"]);
  // La medida del auditor parte de la misma base; lo borrado no se congela porque git no tiene nada que guardar.
  const current = await readUnitCodeRun(root, UNIT);
  assert.deepEqual(await uncommittedCandidatePaths(root, UNIT, current), ["src/nuevo.mjs", "src/previo-editado.mjs"]);
  assert.deepEqual((await candidateChanges(root, UNIT)).candidate.map((entry) => entry.path),
    ["src/nuevo.mjs", "src/previo-borrado.mjs", "src/previo-editado.mjs"]);
});

// I1 (21.1.0, #95): quién escribe cada área de `.Nilo/` lo dice una sola tabla.
// Hasta 21.0.0 todo `.Nilo/` era «estado del harness» y se permitía: un agente
// reescribía con Edit una instantánea, un claim o un hook sin dejar rastro.
test("I1 (21.1.0): el gate permite lo que redacta un agente en .Nilo/ y deniega lo de la CLI con su comando, a cualquier agente", async (t) => {
  const { root, claims } = await enParalelo(t, "areas");
  await ligar(root, claims[UNIT], "ag-unit");
  const redactable = [".Nilo/runtime/planning/unit.json", ".Nilo/runtime/planning/sub/owner.json", ".Nilo/runtime/human-gate-answers.json",
    ".Nilo/runtime/evidence/retest.txt", ".Nilo/exploration/drafts/h.json", ".Nilo/docs/nota.md"];
  const deLaCli = {
    ".Nilo/scm/HEAD": /nilo scm:commit/, ".Nilo/scm/snapshots/abc.json": /nilo scm:commit/, ".Nilo/scm/objects/ab/cd": /nilo scm:commit/,
    ".Nilo/hooks/claude-write-gate.mjs": /nilo agents:hooks:sync/, ".Nilo/runtime/claims/X.json": /nilo claim/, ".Nilo/runtime/reservations/X.json": /nilo claim/,
    ".Nilo/runtime/code-runs/X.json": /code:run/, ".Nilo/runtime/findings/X.json": /finding:add/, ".Nilo/runtime/finding-evidence/X.txt": /finding:add/,
    ".Nilo/config.json": /nilo scm:use/, ".Nilo/manifest.json": /nilo upgrade/, ".Nilo/prompts/developer.md": /nilo upgrade/, ".Nilo/guides/audit.md": /nilo upgrade/,
    ".Nilo/exploration/findings/H-001.json": /explore:/, ".Nilo/exploration/runs.json": /explore:/, ".Nilo/work/work-plan.json": /work:/,
    ".Nilo/work/queue/x/units/u.json": /almacén de trabajo/, ".Nilo/work/index.json": /vista derivada/, ".Nilo/OWNER.md": /owner:set/,
    ".Nilo/CURRENT.json": /nilo generate/, ".Nilo/runtime/deploy.json": /comando que lo registra/, ".Nilo/runtime/nota.json": /no es un área declarada.*evidence\/UNIT/s, ".Nilo/sessions/s.json": /comando que lo registra/,
    ".Nilo/area-nueva/x.json": /no es un área declarada/, ".Nilo/raro.txt": /no es un área declarada/,
    // MEM1 (1.4.0): la memoria la escribe un agente sólo por su comando, que comprueba secretos y repetidos y la deja buscable.
    ".Nilo/memory/MEMORY.md": /nilo memory:add/, ".Nilo/memory/proyecto.md": /nilo memory:add/,
  };
  const reservas = async () => JSON.stringify(await liveReservations(root));
  const antes = await reservas();
  for (const agente of ["ag-unit", "ag-suelto", null]) {
    for (const path of redactable) {
      const veredicto = await escribe(root, path, agente);
      assert.equal(veredicto.decision, "allow", `${agente} redacta ${path}`);
      assert.equal(veredicto.extension, undefined, `${path} no es del producto ni se suma a una reserva`);
    }
    for (const [path, comando] of Object.entries(deLaCli)) {
      for (const forma of [path, join(root, path), path.replaceAll("/", "\\")]) {
        const veredicto = await escribe(root, forma, agente);
        assert.equal(veredicto.decision, "deny", `${agente} escribe ${forma}`);
        assert.match(veredicto.reason, comando, `${agente} escribe ${forma}`);
      }
    }
  }
  assert.equal(await reservas(), antes, "ninguna reserva creció");
  // La configuración del host sigue fuera de la tabla, y el producto sigue con sus reservas.
  assert.equal((await escribe(root, ".claude/settings.json")).decision, "allow");
  assert.equal((await escribe(root, "src/a.mjs", "ag-unit")).unit, UNIT);
});
