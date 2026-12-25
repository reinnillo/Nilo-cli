import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * `depends_on` se cambia con `work:update` (A2, 10.0.0; #85). Al replanificar,
 * dos planners lo cambiaron a mano porque `work:amend` lo rechazaba, y nada
 * comprobaba el grafo al escribir. Cada dependencia que se añade existe, no es
 * la propia unit, no vive en una fase posterior, no retiene una unit que ya
 * pasó su claim y, con la lista nueva, no cierra un ciclo.
 */

const INITIATIVE = "dependencias";
const REASON = "El Human-Gate cambió el orden en que se construye";

async function fixture(t, { units = 4, later = 1 } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-deps-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "p");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Dependencias" }));
  const root = await resolveProject(created);
  const add = (index, placement = {}) => addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, kind: "general", assignedRole: "orchestrator",
    goal: `Informe ${index} del orden de construcción`, risk: "low", writeSet: [`docs/informe-${index}.md`], acceptance: ["El informe existe"],
    tests: ["node --version"], ...placement });
  const first = [];
  for (let index = 0; index < units; index += 1) first.push((await add(index)).id);
  const second = [];
  for (let index = 0; index < later; index += 1) {
    second.push((await add(units + index, index === 0 ? { phaseTitle: "Entrega", phaseKind: "entrega", blockTitle: "Entrega del informe" }
      : { phase: "P-001", block: "B-001" })).id);
  }
  return { root, first, second };
}

const relink = (root, id, dependsOn) => updateAuthorizedUnit({ project: root, id, spec: { depends_on: dependsOn }, reason: REASON });
const raw = async (root, id) => readFile((await getWorkItem(root, id)).path, "utf8");

test("#85: el planner cambia depends_on con work:update, queda constancia y el claim lo refleja", async (t) => {
  const { root, first: [a, b, c, d] } = await fixture(t);
  const { item, change } = await relink(root, b, [a]);
  assert.deepEqual(item.depends_on, [a]);
  assert.deepEqual(change.fields, ["depends_on"]);
  assert.deepEqual(change.previous, { depends_on: [] });
  await assert.rejects(claimWorkItem({ project: root, id: b, owner: "planner-1", role: "orchestrator", ttlSeconds: 60 }),
    new RegExp(`depende de ${a} en estado READY`));

  const { item: freed } = await relink(root, b, []);
  assert.deepEqual(freed.depends_on, []);
  assert.deepEqual(freed.changes.map((entry) => entry.previous.depends_on), [[], [a]]);
  assert.equal((await claimWorkItem({ project: root, id: b, owner: "planner-1", role: "orchestrator", ttlSeconds: 60 })).role, "orchestrator");
  await relink(root, c, [a, d]);
  assert.deepEqual((await getWorkItem(root, c)).item.depends_on, [a, d].sort());
});

test("sobre una cadena, toda arista que cierra un ciclo se rechaza sin escribir y el resto se admite", async (t) => {
  const { root, first: chain } = await fixture(t);
  // chain[i] depende de chain[i-1]: chain[j] depende, transitivamente, de toda chain[i] con i < j.
  for (let index = 1; index < chain.length; index += 1) await relink(root, chain[index], [chain[index - 1]]);
  for (let from = 0; from < chain.length; from += 1) {
    const current = (await getWorkItem(root, chain[from])).item.depends_on;
    for (let to = 0; to < chain.length; to += 1) {
      if (to === from || current.includes(chain[to])) continue;
      const before = await raw(root, chain[from]);
      if (to > from) {
        await assert.rejects(relink(root, chain[from], [...current, chain[to]]),
          (error) => { assert.match(error.message, /^WORK-UPDATE-DEPENDENCY: 1 dependencia/); assert.match(error.errors[0], /cierra un ciclo de dependencias/); return true; },
          `${chain[from]} -> ${chain[to]}`);
        assert.equal(await raw(root, chain[from]), before);
      } else {
        await relink(root, chain[from], [...current, chain[to]]);
        await relink(root, chain[from], current);
      }
    }
  }
});

test("la propia unit, una inexistente y una de fase posterior se rechazan juntas; la de una fase anterior se admite", async (t) => {
  const { root, first: [a, b], second: [late] } = await fixture(t, { units: 2 });
  const before = await raw(root, a);
  await assert.rejects(relink(root, a, [a, `${INITIATIVE}/U-999`, late, b]), (error) => {
    assert.match(error.message, /^WORK-UPDATE-DEPENDENCY: 3 dependencia\(s\)/);
    // La lista se ordena como la guarda la unit.
    assert.deepEqual(error.errors.map((entry) => entry.split(":")[0]), [a, late, `${INITIATIVE}/U-999`]);
    assert.match(error.errors[0], /de sí misma/);
    assert.match(error.errors[1], /fase P-001 .* P-000, anterior; next no abre P-001/);
    assert.match(error.errors[2], /no existe/);
    return true;
  });
  assert.equal(await raw(root, a), before);
  await assert.rejects(relink(root, a, ["no es una referencia"]), /WORK-UPDATE-INVALID: .*depends_on/);
  await assert.rejects(relink(root, a, `${b}`), /WORK-UPDATE-INVALID: depends_on debe ser la lista completa/);
  assert.deepEqual((await relink(root, late, [a])).item.depends_on, [a]);
});

test("una unit en curso o entregada no gana una dependencia sin terminar; quitar y añadir una terminada se admite", async (t) => {
  const { root, first: [a, b, c] } = await fixture(t);
  await relink(root, b, [c]);
  for (const status of ["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST"]) {
    await updateWorkItem(root, b, { status });
    await assert.rejects(relink(root, b, [a, c]), (error) => {
      assert.match(error.errors[0], new RegExp(`^${a}: está READY y ${b} está ${status}; su claim ya pasó el control de dependencias`));
      return true;
    }, status);
  }
  await updateWorkItem(root, b, { status: "IN_PROGRESS" });
  assert.deepEqual((await relink(root, b, [])).item.depends_on, [], "quitar dependencias se admite en todo estado abierto");
  await updateWorkItem(root, a, { status: "DONE" });
  assert.deepEqual((await relink(root, b, [a])).item.depends_on, [a], "una dependencia terminada no retiene a nadie");
  await updateWorkItem(root, b, { status: "DONE" });
  await assert.rejects(relink(root, b, []), /WORK-UPDATE-CLOSED/);
});
