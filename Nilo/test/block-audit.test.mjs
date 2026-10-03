import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { claimBlock, claimWorkItem, heartbeatBlockClaim, listClaims, releaseBlockClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { completeUnitDelegations, createDelegation, startAgentSession } from "#agents/agents";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { CODE_UNIT, delegar, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Auditoría por bloque (8.1.0, #84).
 *
 * El planner marca un bloque `audit: "block"`. Sus developers trabajan en
 * paralelo; cuando todas sus units entregan, un solo auditor juzga el bloque
 * entero, un FAIL devuelve al developer sólo la unit culpable, y con todo el
 * bloque en PASS Nilo lo commitea en un commit y lo certifica junto.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-audit-${process.pid}`);

const INITIATIVE = "bloque-entero";
const BLOCK = `${INITIATIVE}/B-000`;
const LETRAS = ["a", "b", "c"];
const AUDITOR = "aud-bloque";

const DESARROLLO = { phaseTitle: "Construcción", phaseKind: "desarrollo", phaseDeliverable: "Los helpers construidos",
  phaseExitCriteria: "Sus units están en DONE", sessionTitle: "Helpers", sessionGoal: "Construir los helpers del bloque" };

function codeUnit(letra) {
  const area = `src/${letra}/**`;
  return { ...CODE_UNIT, title: `Construir el helper ${letra}`,
    scope: { read_paths: [area], write_paths: [area], forbidden_paths: [], max_files_changed: 5 },
    implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: [`src/${letra}/base.mjs`] } };
}

/** Un proyecto con un bloque `audit: block` de tres units de código con write-sets disjuntos. */
async function bloque(t, name, { audit = "block" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  for (const letra of LETRAS) await mkdir(join(created, "src", letra), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloque entero" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"f".repeat(64)}`;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  const units = [];
  for (const [index, letra] of LETRAS.entries()) {
    const placement = index === 0 ? { ...DESARROLLO, blockTitle: "Helpers del bloque", blockScope: ["src/**"], ...(audit ? { blockAudit: audit } : {}) }
      : { phase: "P-000", session: "S-000", block: "B-000" };
    const unit = codeUnit(letra);
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir el helper ${letra} de forma verificable`,
      kind: "code", risk: "medium", readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", ...placement });
    units.push(item.id);
    await writeFile(join(root, "src", letra, "base.mjs"), `export const ${letra} = 0;\n`, "utf8");
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  return { root, units };
}

const letraDe = (unit, units) => LETRAS[units.indexOf(unit)];

/** El developer de la unit abre su ronda, escribe en su write-set sin commitear y la registra. */
async function entregar(root, unit, units, { developer = `dev-${letraDe(unit, units)}`, contenido = 1 } = {}) {
  const letra = letraDe(unit, units);
  // La primera ronda abre el run; la siguiente, tras un FAIL, ya lo tiene abierto.
  if (!(await exists(unitFile(harnessPaths(root).codeRuns, unit)))) await startCodeRun({ project: root, workItemId: unit });
  const claim = await claimWorkItem({ project: root, id: unit, owner: developer, role: "developer", ttlSeconds: 900 });
  const path = `src/${letra}/helper.mjs`;
  await writeFile(join(root, path), `export const helper = ${contenido};\n`, "utf8");
  return recordDeveloperRound({ project: root, id: unit, agentId: developer, claimId: claim.claim_id,
    delegationId: await delegar(root, developer, "developer", unit),
    response: { summary: `Construido el helper ${letra}`, files_changed: [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

const claimsDelBloque = async (root) => (await listClaims(root)).filter((claim) => claim.block === BLOCK);

test("claim --block da un solo claim_id de auditor a todas las units del bloque, y se renueva y se suelta entero", async (t) => {
  const { root, units } = await bloque(t, "claim-bloque");
  for (const unit of units) await entregar(root, unit, units);
  const tomado = await claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" });
  assert.deepEqual(tomado.work_item_ids, units);
  const claims = await claimsDelBloque(root);
  assert.deepEqual(claims.map((claim) => claim.work_item_id).sort(), [...units].sort());
  assert.ok(claims.every((claim) => claim.claim_id === tomado.claim_id && claim.owner === AUDITOR && claim.role === "auditor"));
  const renovado = await heartbeatBlockClaim({ project: root, block: BLOCK, claimId: tomado.claim_id, owner: AUDITOR, ttlSeconds: 1200 });
  assert.deepEqual(renovado.work_item_ids.sort(), [...units].sort());
  await releaseBlockClaim({ project: root, block: BLOCK, claimId: tomado.claim_id, owner: AUDITOR });
  assert.deepEqual(await claimsDelBloque(root), []);
});

test("claim --block es todo o nada: una unit sin entregar o un auditor que entregó parte no toman ninguna", async (t) => {
  const { root, units } = await bloque(t, "claim-todo-o-nada");
  await entregar(root, units[0], units);
  await entregar(root, units[1], units);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }),
    new RegExp(`BLOCK-CLAIM-REFUSED: ${AUDITOR} no puede tomar ${BLOCK} entero; no se reclamó ninguna unit:\\n  - ${units[2]}: `));
  assert.deepEqual(await listClaims(root), []);
  await entregar(root, units[2], units, { developer: AUDITOR });
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }),
    new RegExp(`${units[2].replace("/", "\\/")}: CERTIFICATION-AUDITOR-NOT-INDEPENDENT`));
  assert.deepEqual(await listClaims(root), []);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: "dev-x", role: "developer" }), /BLOCK-CLAIM-ROLE/);
});

test("claim --block y delegation:add --block sólo valen en un bloque que se audita entero", async (t) => {
  const { root, units } = await bloque(t, "claim-por-unit", { audit: null });
  for (const unit of units) await entregar(root, unit, units);
  await assert.rejects(claimBlock({ project: root, block: BLOCK, owner: AUDITOR, role: "auditor" }), /BLOCK-AUDIT-NOT-DECLARED/);
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR,
    objective: "Auditar el bloque entero", skillDecision: { mode: "none", reason: "Sin skills para auditar" } }), /BLOCK-AUDIT-NOT-DECLARED/);
});

test("la delegación del bloque cubre sus units, pide reclamar el bloque y se completa al cerrar la última", async (t) => {
  const { root, units } = await bloque(t, "delegacion-bloque");
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true, workItemId: units[0] });
  const objective = "Auditar el bloque entero contra la unión de write-sets";
  await assert.rejects(createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "developer", agentId: "dev-a",
    objective, skillDecision: { mode: "none", reason: "Sin skills para auditar" } }), /DELEGATION-BLOCK-ROLE/);
  const delegacion = await createDelegation({ project: root, sessionId: session.session_id, block: BLOCK, role: "auditor", agentId: AUDITOR,
    objective, skillDecision: { mode: "none", reason: "Sin skills para auditar" } });
  assert.equal(delegacion.block, BLOCK);
  assert.equal(delegacion.work_item_id, null);
  assert.deepEqual(delegacion.work_item_ids, units);
  assert.deepEqual(delegacion.write_set, ["src/a/**", "src/b/**", "src/c/**"]);
  assert.match(delegacion.launch_prompt, new RegExp(`nilo claim --block ${BLOCK} --owner ${AUDITOR} --role auditor`));
  for (const unit of units) assert.match(delegacion.launch_prompt, new RegExp(`nilo brief --role auditor --id ${unit}`));

  const path = join(harnessPaths(root).runtime, "agents", "delegations", `${delegacion.delegation_id}.json`);
  const estado = async () => JSON.parse(await readFile(path, "utf8")).status;
  assert.deepEqual(await completeUnitDelegations({ project: root, id: units[0] }), [], "quedan units del bloque sin cerrar");
  assert.equal(await estado(), "DISPATCHED");
  for (const unit of units.slice(1)) {
    const { path: unitPath, item } = await getWorkItem(root, unit);
    await writeFile(unitPath, `${JSON.stringify({ ...item, status: "DONE" }, null, 2)}\n`, "utf8");
  }
  assert.equal((await completeUnitDelegations({ project: root, id: units[0] })).length, 1, "la última unit del bloque la cierra");
  assert.equal(await estado(), "COMPLETED");
});

