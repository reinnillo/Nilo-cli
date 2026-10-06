import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { auditRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { harnessPaths } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { candidateChanges, uncommittedCandidatePaths } from "#quality/candidate-plan";
import { readUnitCodeRun } from "#work/candidate";
import { CODE_UNIT, FAIL_CHECK, PASS_CHECK, UNIT, delegar, ejecuta, gitIn, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Reservas (9.0.0). L2: lo que cambió una unit es lo que cubre su reserva —su
 * write-set y sus extensiones— frente a la base de su candidato. Lo de fuera es
 * de otro, sin medirlo: ni la foto del árbol por ronda, ni los escritores en
 * curso, ni las entregas ajenas por contenido (#64, #65, #71, #84).
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-reservations-${process.pid}`);

const HERMANA = "UNIT-HERMANA";

async function escribirRutas(root, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
}

/** Proyecto con la unit (`src/**`) y una hermana de código (`web/**`), las dos con su run abierto y su developer. */
async function enParalelo(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reservations-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  await addAuthorizedWorkItem({ project: root, id: HERMANA, goal: "Unit hermana que entrega la web", kind: "code",
    readSet: ["web/**"], writeSet: ["web/**"], acceptance: [PASS_CHECK.check], tests: ["node --version"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: HERMANA, scope: { ...CODE_UNIT.scope, read_paths: ["web/**"], write_paths: ["web/**"], max_files_changed: 10 } } });
  await escribirRutas(root, { "docs/existente.md": "# en la base\n" });
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-m", "hermana planificada"]);
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  const claims = {};
  for (const [id, owner] of [[UNIT, "dev-unit"], [HERMANA, "dev-hermana"]]) {
    await startCodeRun({ project: root, workItemId: id });
    claims[id] = await claimWorkItem({ project: root, id, owner, role: "developer", ttlSeconds: 900 });
  }
  return { root, base, claims };
}

async function entregar(root, claims, id) {
  const claim = claims[id];
  const run = await recordDeveloperRound({ project: root, id, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "developer", id),
    response: { summary: `Entrega de ${id} con su parte del cambio`, files_changed: [], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  return run.rounds.at(-1).developer;
}

/** Extiende la reserva de `id` con `path`, como lo deja el gate de escritura (L1). */
async function extender(root, id, path) {
  const file = unitFile(harnessPaths(root).reservations, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ unit_id: id, extensions: [{ path, at: new Date().toISOString(), agent_id: "agente" }] }), "utf8");
}

const commitear = (root, paths, message) => { gitIn(root, ["add", "--", ...paths]); gitIn(root, ["commit", "-m", message]); };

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
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "aud-unit", role: "auditor", ttlSeconds: 900 });
  await auditRound({ project: root, id: UNIT, agentId: "aud-unit", claimId: claim.claim_id, delegationId: await delegar(root, "aud-unit", "auditor"),
    checkResults: [FAIL_CHECK], runCommand: ejecuta({ exitCode: 1 }) });
  await releaseClaim({ project: root, id: UNIT, claimId: claim.claim_id, owner: "aud-unit" });
  claims[UNIT] = await claimWorkItem({ project: root, id: UNIT, owner: "dev-unit", role: "developer", ttlSeconds: 900 });
  await escribirRutas(root, { "src/base.mjs": "export const base = 1;\n" });
  assert.deepEqual((await entregar(root, claims, UNIT)).diff.changed_paths, ["src/vista.mjs"]);
});

test("L2: una extensión registrada es de la unit, y el alcance se verifica contra la reserva entera", async (t) => {
  const { root, claims } = await enParalelo(t, "extension");
  await extender(root, UNIT, "docs/existente.md");
  await escribirRutas(root, { "src/vista.mjs": "export const vista = 1;\n", "docs/existente.md": "# la unit lo necesitaba\n",
    "docs/otra.md": "# sin reservar\n" });
  const entrega = await entregar(root, claims, UNIT);
  assert.deepEqual(entrega.diff.changed_paths, ["docs/existente.md", "src/vista.mjs"]);
  assert.equal(entrega.scope_verification.ok, true, "una extensión no es una ruta fuera de alcance");
  const changes = await candidateChanges(root, UNIT);
  assert.deepEqual(changes.extensions, ["docs/existente.md"]);
  assert.deepEqual(changes.candidate, [{ path: "docs/existente.md", in_scope: false }, { path: "src/vista.mjs", in_scope: true }]);
  assert.ok(changes.undelivered.some((entry) => entry.path === "docs/otra.md" && !entry.in_scope));
});
