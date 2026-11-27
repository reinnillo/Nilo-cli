import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NEXT_TIME_BUDGET_MS } from "#agents/hooks";
import { PER_BLOCK, UNITS, proyectoGrande } from "./support/large-project.mjs";

/**
 * Presupuesto de tiempo de `next` (S2, 9.0.0). El hook de contexto lo ejecuta
 * en cada turno y cada vez que un subagente devuelve, y lo corta al pasar
 * `NEXT_TIME_BUDGET_MS`. Con 200 units en paralelo tardaba unos 30 s, porque
 * buscar una unit leía todas: en un proyecto grande el hook nunca inyectaba
 * nada. Se mide sobre la CLI, como la ejecuta el hook.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-budget-${process.pid}`);

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const CPU_USAGE = new URL("./support/cpu-usage.mjs", import.meta.url).href;

/**
 * Se compara el tiempo de CPU del proceso de `next`, no su reloj de pared:
 * `node --test` corre los ficheros en paralelo, y dentro de `npm run check` el
 * reloj de pared incluye la CPU de las demás pruebas. El defecto que esto guarda
 * (buscar una unit leía todas) es trabajo de `next`, y su CPU lo mide.
 */
test(`S2: next sobre ${UNITS} units en paralelo responde dentro del presupuesto del hook`, async (t) => {
  const root = await proyectoGrande(t);
  const started = Date.now();
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    execFile(process.execPath, ["--import", CPU_USAGE, CLI, "next", "--project", root, "--compact"],
      { env: { ...process.env, NILO_AGENT: "1" }, maxBuffer: 16 * 1024 * 1024 },
      (error, out, err) => (error ? reject(error) : resolve({ stdout: out, stderr: err })));
  });
  const elapsed = Date.now() - started;
  const cpu = Number(/NILO_CPU_MS=(\d+)/.exec(stderr)?.[1]);
  const payload = JSON.parse(stdout);
  // La fixture es la que se mide: todas en curso, cada una con su agente y su bloque.
  assert.equal(payload.in_flight.length, UNITS - 1, "las sembradas y la creada por la API están en curso; la otra creada espera en el lote");
  assert.ok(payload.in_flight.every((entry) => entry.agent && entry.block), "cada unit en curso con su agente y su bloque");
  assert.equal(payload.blocks.length, UNITS / PER_BLOCK);
  assert.ok(Number.isFinite(cpu), `la precarga no informó el tiempo de CPU de next: ${stderr}`);
  t.diagnostic(`next: ${cpu} ms de CPU, ${elapsed} ms de reloj`);
  assert.ok(cpu < NEXT_TIME_BUDGET_MS,
    `next usó ${cpu} ms de CPU (${elapsed} ms de reloj) con ${UNITS} units en paralelo; el hook lo corta a los ${NEXT_TIME_BUDGET_MS} ms`);
});
