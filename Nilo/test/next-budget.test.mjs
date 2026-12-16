import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NEXT_TIME_BUDGET_MS } from "#agents/hooks";
import { PER_BLOCK, UNITS, proyectoGrande } from "./support/large-project.mjs";
import { REPORTED_SIZE, proyectoDelReporte } from "./support/reported-large-project.mjs";
import { readLiveClaims } from "#work/claim-liveness";
import { nextDecision } from "#work/next";
import { readUnownedMeasure } from "#work/unowned-changes";
import { recordStage } from "#runtime/timing-ledger";
import { openBlockFollowUps } from "#work/block-follow-ups";

/**
 * Presupuesto de tiempo de `next` (S2, 9.0.0; N4, 1.0.24). El hook de contexto
 * lo ejecuta en cada turno y cada vez que un subagente devuelve, y lo corta al
 * pasar `NEXT_TIME_BUDGET_MS`; el hook Stop decide con él si la sesión sigue.
 * Con 200 units en paralelo tardaba unos 30 s, porque buscar una unit leía
 * todas. Con una raíz sin git y 20 repos anidados tardaba 10 s, porque cada
 * repo recorría el árbol y lanzaba cuatro procesos de git en serie. El
 * presupuesto se mide por los ejes que cuestan —units, repos anidados y raíz
 * sin git—, con `next` y con el hook Stop, sobre la CLI, como los ejecuta el
 * hook. El techo es la mitad del presupuesto: el margen de una máquina cargada.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-budget-${process.pid}`);

const REPOS = 50;
const CEILING_MS = NEXT_TIME_BUDGET_MS / 2;
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const CPU_USAGE = new URL("./support/cpu-usage.mjs", import.meta.url).href;

/**
 * Se compara el tiempo de CPU del proceso, no su reloj de pared: `node --test`
 * corre los ficheros en paralelo, y dentro de `npm run check` el reloj de pared
 * incluye la CPU de las demás pruebas. Los defectos que esto guarda (buscar una
 * unit leía todas; cada repo recorría el árbol y lanzaba sus procesos de git en
 * serie) son trabajo del proceso, y su CPU lo mide: con 50 repos, el código de
 * 1.0.23 gastaba 11,8 s de CPU. Cuántos procesos de git lanza una decisión lo
 * vigila `installation-topology.test.mjs`.
 */
async function medir(root, args, input = "") {
  const started = Date.now();
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--import", CPU_USAGE, CLI, ...args, "--project", root],
      { env: { ...process.env, NILO_AGENT: "1" }, maxBuffer: 16 * 1024 * 1024 },
      (error, out, err) => (error ? reject(error) : resolve({ stdout: out, stderr: err })));
    child.stdin.end(input);
  });
  const cpu = Number(/NILO_CPU_MS=(\d+)/.exec(stderr)?.[1]);
  assert.ok(Number.isFinite(cpu), `la precarga no informó el tiempo de CPU: ${stderr}`);
  return { payload: JSON.parse(stdout), cpu, elapsed: Date.now() - started };
}

const PROYECTOS = [
  { name: `${UNITS} units en paralelo`, units: UNITS, repos: 0 },
  { name: `una raíz sin git con ${REPOS} repos anidados`, units: 0, repos: REPOS },
  { name: `${UNITS} units y ${REPOS} repos anidados bajo una raíz sin git`, units: UNITS, repos: REPOS },
];

test("NX2: next responde con decenas de initiatives, seguimientos, claims e historia archivada", async (t) => {
  const root = await proyectoDelReporte(t);
  assert.equal((await readLiveClaims(root)).length, REPORTED_SIZE.units - REPORTED_SIZE.initiatives, "el fixture tiene claims reales, además de delegaciones");
  assert.equal((await openBlockFollowUps(root)).length, REPORTED_SIZE.followUps, "los seguimientos siguen abiertos en el caso medido");
  const next = await medir(root, ["next", "--compact"]);
  assert.equal(next.payload.open_units, REPORTED_SIZE.units);
  // La compacta lista lo de la initiative activa y cuenta en elsewhere lo de las demás (NX1, 1.5.0).
  const total = (section) => (next.payload[section]?.length ?? 0) + (next.payload.elsewhere?.[section] ?? 0);
  assert.equal(total("in_flight"), REPORTED_SIZE.units - REPORTED_SIZE.initiatives);
  assert.equal(total("blocks"), REPORTED_SIZE.initiatives);
  t.diagnostic(`NX2: ${next.cpu} ms CPU; ${next.elapsed} ms reloj`);
  const stages = [];
  await nextDecision({ project: root }, { onStage: async (stage) => { stages.push(stage); await recordStage(root, stage); } });
  for (const stage of stages) t.diagnostic(`${stage.stage}: ${Date.parse(stage.ended_at) - Date.parse(stage.started_at)} ms reloj, ${stage.cpu_ms} ms CPU`);
  assert.ok(stages.some((stage) => stage.stage === "insumos"), "la medición distingue la consulta de runs por unit");
  // El mismo indicador que los otros tamaños: la pared incluye a los demás procesos de la suite.
  assert.ok(next.cpu < CEILING_MS, `next usó ${next.cpu} ms CPU (${next.elapsed} ms reloj); techo ${CEILING_MS} ms CPU`);
});

for (const proyecto of PROYECTOS) {
  test(`S2/N4: next y el hook Stop sobre ${proyecto.name} responden dentro de la mitad del presupuesto`, async (t) => {
    const root = await proyectoGrande(t, proyecto);
    const next = await medir(root, ["next", "--compact"]);
    // La fixture es la que se mide: las units en curso, cada una con su agente y su bloque, y lo sin commitear de cada repo.
    if (proyecto.units) {
      assert.equal(next.payload.in_flight.length, proyecto.units - 1, "las sembradas y la creada por la API están en curso; la otra creada espera en el lote");
      assert.ok(next.payload.in_flight.every((entry) => entry.agent && entry.block), "cada unit en curso con su agente y su bloque");
      assert.equal(next.payload.blocks.length, proyecto.units / PER_BLOCK);
    }
    const stop = await medir(root, ["autonomy:hook"], JSON.stringify({ hook_event_name: "Stop", session_id: randomUUID() }));
    // El cierre del turno mide lo sin commitear de cada repo y lo guarda (RD2, 1.6.0); next enseña esa medida sin recorrer el árbol.
    if (proyecto.repos) assert.equal((await readUnownedMeasure(root))?.total, proyecto.repos, "el cierre del turno leyó cada repo anidado");
    t.diagnostic(`next: ${next.cpu} ms de CPU, ${next.elapsed} ms de reloj; Stop: ${stop.cpu} ms de CPU, ${stop.elapsed} ms de reloj`);
    for (const [label, run] of [["next", next], ["el hook Stop", stop]]) {
      assert.ok(run.cpu < CEILING_MS, `${label} usó ${run.cpu} ms de CPU (${run.elapsed} ms de reloj) con ${proyecto.name}; `
        + `el techo es ${CEILING_MS} ms, la mitad de lo que el hook espera (${NEXT_TIME_BUDGET_MS} ms)`);
    }
  });
}
