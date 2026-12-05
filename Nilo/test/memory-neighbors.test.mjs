import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { finishMemoryReview, prepareMemoryReview } from "#knowledge/memory-maintenance";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-vecinas-${process.pid}`);
const memoryDir = (root) => join(root, ".Nilo", "memory");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-vecinas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vecinas", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(memoryDir(root), { recursive: true });
  return root;
}

/** Mil entradas distintas: cada una habla de su propio módulo con palabras propias. */
async function thousand(root) {
  for (let index = 0; index < 1000; index += 1) {
    const name = `modulo-${String(index).padStart(4, "0")}`;
    await writeFile(join(memoryDir(root), `${name}.md`), renderMemoryEntry({ name, description: `El módulo m${index} guarda la tabla t${index}`,
      type: "project", sources: [], stale: null, body: `La tabla t${index} vive en el esquema e${index} y la lee el servicio s${index}.` }), "utf8");
  }
}

test("MEM4: con 1.000 entradas, dos que dicen lo mismo con nombres lejanos salen como par, y memory:add avisa de la parecida", async (t) => {
  const root = await fixture(t);
  await thousand(root);
  const deploy = "Las facturas se despliegan en Fly desde la rama principal con el workflow de despliegue nocturno";
  await writeFile(join(memoryDir(root), "a-despliegue-facturas.md"), renderMemoryEntry({ name: "a-despliegue-facturas",
    description: "Cómo se despliegan las facturas", type: "project", sources: [], stale: null, body: deploy }), "utf8");
  await writeFile(join(memoryDir(root), "z-facturas-fly.md"), renderMemoryEntry({ name: "z-facturas-fly",
    description: "Dónde y cómo se despliegan las facturas", type: "project", sources: [], stale: null, body: deploy }), "utf8");
  await syncMemoryIndex({ project: root });

  // Hasta 1.3.0 la revisión comparaba una ventana de 200 entradas por orden de nombre: a… y z… no coincidían nunca.
  const review = await prepareMemoryReview({ project: root });
  assert.deepEqual(review.candidates.map((pair) => pair.names), [["a-despliegue-facturas", "z-facturas-fly"]]);
  assert.equal(review.coverage.round.total, 1002);

  // Hasta 1.3.0 sólo se rechazaba una descripción idéntica: una tercera con otras palabras pasaba sin aviso.
  const added = await writeMemory({ project: root, name: "despliegue-nocturno", description: "El despliegue nocturno de facturas", body: deploy });
  assert.deepEqual(added.similar.map((item) => item.name).sort(), ["a-despliegue-facturas", "z-facturas-fly"]);
  assert.ok(added.similar.every((item) => item.similarity >= 0.5 && item.similarity <= 1));
  assert.match(added.similar_hint, /actualiza esa/);
  const unrelated = await writeMemory({ project: root, name: "color-marca", description: "El color de la marca es el verde oliva", body: "Verde oliva en botones y enlaces." });
  assert.deepEqual(unrelated.similar, []);
  assert.equal(unrelated.similar_hint, undefined);

  // Un par juzgado como distinto no vuelve mientras ninguna de las dos cambie.
  await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "distinct", reason: "Uno es el cómo y otro el dónde" }] } });
  let next = await prepareMemoryReview({ project: root });
  assert.ok(!next.candidates.some((pair) => pair.names.join(",") === "a-despliegue-facturas,z-facturas-fly"));
  assert.ok(next.candidates.some((pair) => pair.names.includes("despliegue-nocturno")), "la entrada nueva se examina primero");
});

test("MEM4: la vuelta de la revisión recorre toda la memoria y dice cuántas pasadas faltan", async (t) => {
  const root = await fixture(t);
  await thousand(root);
  await syncMemoryIndex({ project: root });
  const seen = new Set();
  let review;
  for (let pass = 0; pass < 5; pass += 1) {
    review = await prepareMemoryReview({ project: root, now: () => new Date(Date.UTC(2026, 11, 5, pass)) });
    assert.equal(review.status, "completed", "mil entradas distintas no dan pares");
    // Al completar la vuelta empieza la siguiente: vuelven a faltar cinco pasadas.
    assert.equal(review.coverage.round.passes_left, pass === 4 ? 5 : 4 - pass);
    seen.add(review.coverage.round.examined);
  }
  assert.equal(review.coverage.round.examined, 0);
  assert.equal(review.coverage.round.last_completed_at, new Date(Date.UTC(2026, 11, 5, 4)).toISOString());
  assert.deepEqual([...seen], [200, 400, 600, 800, 0]);
});
