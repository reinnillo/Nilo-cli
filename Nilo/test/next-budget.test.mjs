import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { startCodeRun } from "#execution/code-run";
import { unitFile } from "#work/unit-ref";
import { unitFileName } from "#work/unit-storage";
import { NEXT_TIME_BUDGET_MS } from "#agents/hooks";
import { CODE_UNIT, delegar } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Presupuesto de tiempo de `next` (S2, 9.0.0). El hook de contexto lo ejecuta
 * en cada turno y cada vez que un subagente devuelve, y lo corta al pasar
 * `NEXT_TIME_BUDGET_MS`. Con 200 units en paralelo tardaba unos 30 s, porque
 * buscar una unit leía todas: en un proyecto grande el hook nunca inyectaba
 * nada. Se mide sobre la CLI, como la ejecuta el hook.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-budget-${process.pid}`);

const UNITS = 200;
const PER_BLOCK = 4;
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const CPU_USAGE = new URL("./support/cpu-usage.mjs", import.meta.url).href;
const ref = (index) => `fixture/U-${String(index).padStart(3, "0")}`;
const area = (index) => `src/area-${String(index).padStart(3, "0")}`;
const agent = (index) => `dev-area-${String(index).padStart(3, "0")}`;

/** Copia el texto de un fichero de la unit 0 como el de la unit `index`. */
function cloned(text, index, ids) {
  let out = text.replaceAll(ref(0), ref(index)).replaceAll(area(0), area(index)).replaceAll(agent(0), agent(index));
  for (const id of ids) out = out.replaceAll(id, randomUUID());
  return out;
}

/**
 * Un proyecto con `UNITS` units de código en bloques de `PER_BLOCK`, cada una
 * con su run abierto, su delegación y el claim vivo de su developer. Las dos
 * primeras se crean por la API; las demás se siembran como copias de la
 * primera, con su id, su carpeta, su agente y sus uuids, para no pagar minutos
 * de `work:add` y `claim` en cada ejecución de la suite.
 */
async function proyectoGrande(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-budget-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "grande");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Grande" }));
  const root = await resolveProject(created);
  const paths = harnessPaths(root);
  for (const index of [0, 1]) {
    const write = [`${area(index)}/**`];
    const placement = index === 0
      ? { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos", phaseExitCriteria: "Sus units están en DONE",
        blockTitle: "Bloque 000", blockScope: ["src/**"] }
      : { phase: "P-000", block: "B-000" };
    await addAuthorizedWorkItem({ project: root, initiativeId: "fixture", ...placement, goal: `Construir el helper de ${area(index)}`,
      kind: "code", risk: "medium", readSet: write, writeSet: write, acceptance: ["La suite termina en verde"], tests: ["node --version"],
      assignedRole: "developer", codeUnit: { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: write, write_paths: write } } });
  }
  await startCodeRun({ project: root, workItemId: ref(0) });
  await delegar(root, agent(0), "developer", ref(0));
  await claimWorkItem({ project: root, id: ref(0), owner: agent(0), role: "developer" });

  const units = join(paths.queue, "fixture", "units");
  const delegations = join(paths.runtime, "agents", "delegations");
  const [delegationFile] = (await readdir(delegations)).filter((name) => name.includes(agent(0)));
  const sources = {
    unit: await readFile(join(units, unitFileName(ref(0))), "utf8"),
    run: await readFile(unitFile(paths.codeRuns, ref(0)), "utf8"),
    claim: await readFile(unitFile(paths.claims, ref(0)), "utf8"),
    delegation: await readFile(join(delegations, delegationFile), "utf8"),
  };
  const ids = [JSON.parse(sources.run).run_id, JSON.parse(sources.claim).claim_id, JSON.parse(sources.delegation).delegation_id];
  const treePath = join(paths.queue, "fixture", "initiative.json");
  const tree = JSON.parse(await readFile(treePath, "utf8"));
  const [phase] = tree.phases;
  for (let index = 2; index < UNITS; index += 1) {
    await writeFile(join(units, unitFileName(ref(index))), cloned(sources.unit, index, []), "utf8");
    await writeFile(unitFile(paths.codeRuns, ref(index)), cloned(sources.run, index, ids), "utf8");
    await writeFile(unitFile(paths.claims, ref(index)), cloned(sources.claim, index, ids), "utf8");
    await writeFile(join(delegations, `${randomUUID()}.json`), cloned(sources.delegation, index, ids), "utf8");
    const number = Math.floor(index / PER_BLOCK);
    const blockId = `B-${String(number).padStart(3, "0")}`;
    let block = phase.blocks.find((entry) => entry.id === blockId);
    if (!block) phase.blocks.push(block = { id: blockId, scope: ["src/**"], title: `Bloque ${String(number).padStart(3, "0")}`, status: "READY", units: [] });
    block.units.push({ id: `U-${String(index).padStart(3, "0")}`, title: `Construir el helper de ${area(index)}`, status: "READY", work_item_id: ref(index) });
  }
  tree.sequences = { ...tree.sequences, block: phase.blocks.length, unit: UNITS };
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`, "utf8");
  // El proyecto grande se clona en disco: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "g@e.invalid"); git("config", "user.name", "G"); git("add", "."); git("commit", "-m", "base");
  return root;
}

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
