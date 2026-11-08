import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { BASES, CODE_UNIT, PASS_CHECK, ejecutar, gitIn } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, planningSession, withClosedSibling } from "./support/planning.mjs";

const { id: _legado, ...CONTRATO } = CODE_UNIT;
const ALFA = "alfa-uno/U-000";
const BETA = "beta-dos/U-000";

/** Proyecto con dos initiatives, cada una con su U-000 creada por el camino real. */
async function proyecto(parent) {
  const created = join(parent, "dos-u000");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Dos U-000" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  for (const initiativeId of ["alfa-uno", "beta-dos"]) {
    const created = await addAuthorizedWorkItem({ project: root, initiativeId, goal: `Unit de ${initiativeId} que llega a DONE`, risk: "medium",
      readSet: ["src/**"], writeSet: ["src/**"], acceptance: [PASS_CHECK.check], tests: ["node --version"],
      kind: "code", codeUnit: CONTRATO, phaseTitle: "Desarrollo", phaseKind: "desarrollo", blockTitle: "Rutas" });
    assert.equal(created.id, `${initiativeId}/U-000`);
    await withClosedSibling(root, created.id);
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  BASES.set(root, gitIn(root, ["rev-parse", "HEAD"]));
  return root;
}

async function ficheros(directory, base = directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await ficheros(path, base));
    else found.push(relative(base, path).replaceAll("\\", "/"));
  }
  return found;
}

const terminada = async (root, ref) => (await getWorkItem(root, ref)).item.status === "DONE";

// Dos initiatives numeran desde 000, así que las dos tienen su U-000. Todo el
// runtime de una unit cuelga de la clave de su referencia completa: si algún
// fichero se nombrara por el número suelto, las dos units se pisarían.
test("dos initiatives con su U-000 completan su ciclo en paralelo sin compartir ningún fichero de runtime", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-dos-u000-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent);

  // beta arranca su ciclo antes de que next lleve a alfa: los dos runs conviven.
  await ejecutar(root, `nilo code:run:start --id ${BETA}`);
  await ejecutar(root, `nilo claim --id ${BETA} --owner dev-a --role developer`);
  await ejecutar(root, `nilo code:run:develop --id ${BETA}`);

  const trail = [];
  for (let step = 0; step < 60 && !(await terminada(root, ALFA) && await terminada(root, BETA)); step += 1) {
    const payload = await nextAction({ project: root, sessionId: await planningSession(root) });
    assert.equal(payload.next.owner_decision ?? false, false, `decisión del propietario tras ${trail.join(" → ")}`);
    // next imprime siempre la referencia completa, nunca el número suelto.
    assert.doesNotMatch(payload.next.command, /--id U-\d{3}\b/);
    trail.push(payload.next.command);
    await ejecutar(root, payload.next.command);
  }
  assert.equal(await terminada(root, ALFA), true, trail.join(" → "));
  assert.equal(await terminada(root, BETA), true, trail.join(" → "));
  // next sirve a las dos: por su unit o por su bloque, que el auditor juzga entero (U1, 9.0.0).
  assert.ok(trail.some((command) => command.includes("alfa-uno/")) && trail.some((command) => command.includes("beta-dos/")), trail.join(" → "));

  const runtime = [...await ficheros(join(root, ".Nilo", "runtime")), ...(await ficheros(join(root, ".Nilo", "sessions"))).map((path) => `sessions/${path}`),
    ...(await ficheros(join(root, ".Nilo", "work", "history", "events"))).map((path) => `history/${path}`)];
  const porUnit = (key) => runtime.filter((path) => path.split("/").some((segment) => segment.startsWith(key) || segment.includes(`-${key}`)));
  const alfa = porUnit("alfa-uno--U-000"); const beta = porUnit("beta-dos--U-000");
  // Cada unit tiene su claim soltado, su code-run y su historial: el PASS la cierra (9.0.0), sin recibo ni cierre aparte.
  for (const [ref, files] of [[ALFA, alfa], [BETA, beta]]) {
    for (const area of [/^recovery\//, /^code-runs\//, /^history\//]) {
      assert.ok(files.some((path) => area.test(path)), `${ref} sin fichero en ${area}: ${files.join(", ")}`);
    }
  }
  assert.deepEqual(alfa.filter((path) => beta.includes(path)), [], "ningún fichero de runtime es de las dos units");
  // Ningún fichero se nombra por el número suelto de la unit.
  assert.deepEqual(runtime.filter((path) => path.split("/").some((segment) => /^U-\d{3}/.test(segment))), []);
});
