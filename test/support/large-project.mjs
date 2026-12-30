import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { startCodeRun } from "#execution/code-run";
import { adoptWorkStore } from "#work/store-journal";
import { unitFile } from "#work/unit-ref";
import { unitFileName } from "#work/unit-storage";
import { CODE_UNIT, delegar } from "./code-cycle.mjs";
import { initRepository } from "./git-repo.mjs";
import { addAuthorizedWorkItem } from "./planning.mjs";

/**
 * Un proyecto grande para medir lo que cuesta su tamaño (S2, 9.0.0; 1.0.24):
 * muchas units en curso y muchos repos anidados. Lo usan la prueba del
 * presupuesto de `next` y la del ámbito de lectura de una decisión.
 */

export const UNITS = 200;
export const PER_BLOCK = 4;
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
 * `count` repos git bajo `root`, cada uno con 80 ficheros y uno sin commitear:
 * el primero se crea con git y los demás son copias suyas, para no pagar
 * cientos de procesos de git en cada ejecución de la suite.
 */
async function reposAnidados(root, count) {
  const name = (index) => `app-${String(index).padStart(3, "0")}`;
  const first = join(root, name(0));
  for (let index = 0; index < 80; index += 1) {
    await mkdir(join(first, "src", `d${index % 8}`), { recursive: true });
    await writeFile(join(first, "src", `d${index % 8}`, `f${index}.js`), `export const v = ${index};\n`, "utf8");
  }
  const git = (...args) => execFileSync("git", args, { cwd: first, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q"); git("config", "core.autocrlf", "false");
  git("-c", "user.name=G", "-c", "user.email=g@e.invalid", "add", ".");
  git("-c", "user.name=G", "-c", "user.email=g@e.invalid", "commit", "-q", "-m", "base");
  for (let index = 1; index < count; index += 1) await cp(first, join(root, name(index)), { recursive: true });
  for (let index = 0; index < count; index += 1) await writeFile(join(root, name(index), "src", "sin-commit.js"), "nuevo\n", "utf8");
}

export const SESION_HISTORICA = "sesion-historica-0";
const AYER = new Date(Date.now() - 86_400_000).toISOString();

/**
 * La historia que acumula un proyecto vivo (N1, 1.0.25; el de #102 y #107 tenía
 * 251 initiatives, 1.174 delegaciones, 546 sesiones y 374 runs externos):
 * `count` registros asentados en cada almacén que sólo crece —delegaciones
 * cerradas, sesiones, runs externos terminados y entregados de units que ya no
 * están, sesiones desatendidas terminadas y nombradas, juicios de bloque
 * terminados (VL1, 1.8.4)— y `count / 5`
 * initiatives archivadas con cuatro units, con su diario. Lo vivo no cambia: una
 * decisión tiene que responder lo mismo y costar lo mismo.
 */
async function historiaAsentada(root, count) {
  const paths = harnessPaths(root);
  const delegations = join(paths.runtime, "agents", "delegations");
  const sessions = join(paths.runtime, "agents", "sessions");
  const [source] = (await readdir(delegations)).filter((name) => name.endsWith(".json"));
  const delegation = JSON.parse(await readFile(join(delegations, source), "utf8"));
  await mkdir(sessions, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const id = randomUUID();
    await writeFile(join(delegations, `${id}.json`), JSON.stringify({ ...delegation, delegation_id: id, status: "COMPLETED", completed_at: AYER }));
    const session = index === 0 ? SESION_HISTORICA : randomUUID();
    // La sesión histórica es la del propietario trabajando la cola (SES1, 1.4.0); las demás ya terminaron.
    await writeFile(join(sessions, `${session}.json`), JSON.stringify({ session_id: session, default_role: "orchestrator", provider: "claude", started_at: AYER,
      ...(session === SESION_HISTORICA ? { purpose: "work" } : {}) }));
    const run = `ext-h${index.toString(36)}-${randomBytes(3).toString("hex")}`;
    await mkdir(join(paths.runtime, "external", run), { recursive: true });
    await writeFile(join(paths.runtime, "external", run, "run.json"), JSON.stringify({ run_id: run, status: "COMPLETED", provider: "codex",
      initiative_id: "archivada-0", work_item_id: "archivada-0/U-001", started_at: AYER, finished_at: AYER, delivered_at: AYER, announced_at: AYER }));
    const unattended = `una-h${index.toString(36)}-${randomBytes(3).toString("hex")}`;
    await mkdir(join(paths.runtime, "unattended", unattended), { recursive: true });
    await writeFile(join(paths.runtime, "unattended", unattended, "session.json"), JSON.stringify({ session_id: unattended, status: "COMPLETED",
      started_at: AYER, finished_at: AYER, announced_at: AYER }));
    // Como los deja una versión anterior a 1.8.4: terminados y sin marca, con el veredicto entero dentro.
    const judged = `blk-h${index.toString(36)}-${randomBytes(3).toString("hex")}`;
    await mkdir(join(paths.runtime, "block-runs", judged), { recursive: true });
    await writeFile(join(paths.runtime, "block-runs", judged, "run.json"), JSON.stringify({ run_id: judged, kind: "accept", block: "fixture/B-000", units: ["fixture/U-000"],
      status: index % 2 ? "COMPLETED" : "FAILED", started_at: AYER, heartbeat_at: AYER, finished_at: AYER, claim_id: null, result: { verdict: "PASS", output: "x".repeat(20_000) } }));
  }
  const live = join(paths.queue, "fixture");
  const units = (await readdir(join(live, "units"))).slice(0, 4);
  for (let index = 0; index < count / 5; index += 1) {
    const id = `archivada-${index}`;
    const target = join(paths.work, "history", id);
    await mkdir(join(target, "units"), { recursive: true });
    // Lo archivado es del mismo frente que lo vivo, como lo deja el archivado.
    const original = await readFile(join(live, "initiative.json"), "utf8");
    await writeFile(join(target, "initiative.json"), JSON.stringify({ ...JSON.parse(original.replaceAll("fixture", id)), stream: JSON.parse(original).stream }));
    for (const unit of units) await writeFile(join(target, "units", unit), (await readFile(join(live, "units", unit), "utf8")).replaceAll("fixture", id));
  }
}

/**
 * Un proyecto con `count` units de código en bloques de `PER_BLOCK`, cada una
 * con su run abierto, su delegación y el claim vivo de su developer, y con
 * `repos` repos anidados. Las dos primeras units se crean por la API; las demás
 * se siembran como copias de la primera, con su id, su carpeta, su agente y sus
 * uuids, para no pagar minutos de `work:add` y `claim` en cada ejecución de la
 * suite. Con repos anidados la raíz no tiene git, como en el reporte (1.0.24);
 * sin ellos es la raíz de su repo.
 */
export async function proyectoGrande(t, { units: count = UNITS, repos = 0, history = 0 } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-budget-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "grande");
  await mkdir(created);
  if (repos) await reposAnidados(created, repos);
  else initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Grande", ...(repos ? { scm: "none" } : {}) }));
  const root = await resolveProject(created);
  if (!count) return root;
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
  for (let index = 2; index < count; index += 1) {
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
  tree.sequences = { ...tree.sequences, block: phase.blocks.length, unit: count };
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`, "utf8");
  // El proyecto grande se clona en disco: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  if (history) await historiaAsentada(root, history);
  await adoptWorkStore(root);
  if (repos) return root;
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("add", "."); git("commit", "-m", "base");
  return root;
}

