import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { briefFlash, deliverFlash, deployFlash, listFlashes, showFlash, startFlash } from "#work/flash";
import { writeVerdict } from "#work/next";

async function fixture(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-flash-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Flash" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  await mkdir(join(created, "src"), { recursive: true });
  await writeFile(join(created, "src", "precio.mjs"), "export const precio = (n) => n * 1.21;\n", "utf8");
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  return { root: await resolveProject(created), git };
}

const BRIEF = { agentId: "orq-1", instruction: "El IVA de Canarias es 7 %: aplicar 1.07 cuando la región sea CN.",
  paths: ["src/precio.mjs"], test: 'node -e "process.exit(0)"', deploy: 'node -e "process.exit(0)"' };

test("un flash se abre con la petición urgente, que autoriza el despliegue, y queda documentado desde el primer paso", async (t) => {
  const { root } = await fixture(t, "abrir");
  const flash = await startFlash({ project: root, request: "El checkout cobra IVA peninsular en Canarias: urge corregirlo hoy" });
  assert.equal(flash.id, "FLASH-001");
  assert.equal(flash.status, "INVESTIGATING");
  assert.match(flash.authorization, /petición urgente del propietario autoriza desplegar/);
  assert.equal(flash.document, ".Nilo/work/flash/FLASH-001.md");
  assert.match(await readFile(join(root, flash.document), "utf8"), /## Petición[\s\S]*IVA peninsular en Canarias/);
  assert.equal((await startFlash({ project: root, request: "Otra urgencia distinta que llega a la vez" })).id, "FLASH-002");
  assert.deepEqual((await listFlashes({ project: root })).flashes.map((entry) => entry.id), ["FLASH-001", "FLASH-002"]);
});

test("el brief fija rutas, prueba y despliegue, abre la primera ronda y crece el documento", async (t) => {
  const { root } = await fixture(t, "brief");
  const { id } = await startFlash({ project: root, request: "El checkout cobra IVA peninsular en Canarias: urge corregirlo hoy" });
  for (const [falta, input] of [["rutas", { ...BRIEF, paths: [] }], ["prueba", { ...BRIEF, test: "" }], ["despliegue", { ...BRIEF, deploy: undefined }],
    ["ruta fuera", { ...BRIEF, paths: ["../otro/precio.mjs"] }]]) {
    await assert.rejects(briefFlash({ project: root, id, ...input }), /FLASH-PATHS|test|deploy/, falta);
  }
  const flash = await briefFlash({ project: root, id, ...BRIEF });
  assert.equal(flash.status, "CODING");
  assert.deepEqual(flash.rounds.map((round) => [round.n, round.return_to]), [[1, "deploy"]]);
  const shown = await showFlash({ project: root, id });
  const document = await readFile(join(root, shown.document), "utf8");
  assert.match(document, /## Investigación e indicación al developer[\s\S]*IVA de Canarias[\s\S]*`src\/precio\.mjs`[\s\S]*Prueba específica/);
  assert.match(document, /## Pendiente en el flujo normal/);
  await assert.rejects(briefFlash({ project: root, id, ...BRIEF }), /FLASH-STATE/, "el brief se da una vez, al investigar");
});

test("la CLI abre y lee un flash", async (t) => {
  const { root } = await fixture(t, "cli");
  const cli = new URL("../bin/nilo.mjs", import.meta.url);
  const nilo = (...args) => JSON.parse(execFileSync(process.execPath, [cli.pathname.replace(/^\/([A-Za-z]:)/, "$1"), ...args, "--project", root], { encoding: "utf8" }));
  const flash = nilo("flash:start", "--request", "El banner de mantenimiento no se quita: urge retirarlo");
  assert.equal(flash.id, "FLASH-001");
  const briefed = nilo("flash:brief", "--id", "FLASH-001", "--agent-id", "orq-1", "--instruction", "Quitar el banner del layout principal y su flag",
    "--path", "src/precio.mjs", "--test", 'node -e "process.exit(0)"', "--deploy", 'node -e "process.exit(0)"');
  assert.equal(briefed.status, "CODING");
  assert.deepEqual(nilo("flash:list", "--open").flashes.map((entry) => entry.status), ["CODING"]);
});

// X3: el developer codea, la prueba específica pasa y el orchestrator despliega sin commit ni push.
async function enCodigo(t, name, brief = {}) {
  const data = await fixture(t, name);
  const { id } = await startFlash({ project: data.root, request: "El checkout cobra IVA peninsular en Canarias: urge corregirlo hoy" });
  await briefFlash({ project: data.root, id, ...BRIEF, ...brief });
  return { ...data, id };
}
const codear = (root, content = "export const precio = (n, region) => n * (region === \"CN\" ? 1.07 : 1.21);\n") =>
  writeFile(join(root, "src", "precio.mjs"), content, "utf8");
const commits = (git) => Number(git(["rev-list", "--count", "HEAD"]).trim());

test("la entrega exige cambios dentro de las rutas del flash y una prueba específica en verde", async (t) => {
  const { root, id } = await enCodigo(t, "entrega", { test: 'node -e "process.exit(require(\'fs\').readFileSync(\'src/precio.mjs\',\'utf8\').includes(\'CN\') ? 0 : 1)"' });
  await assert.rejects(deliverFlash({ project: root, id, agentId: "dev-1", summary: "Sin tocar nada todavía" }), /FLASH-NOTHING-DELIVERED/);
  await writeFile(join(root, "src", "otro.mjs"), "export const otro = 1;\n", "utf8");
  await codear(root);
  await assert.rejects(deliverFlash({ project: root, id, agentId: "dev-1", summary: "Corrige el IVA y algo más" }), /FLASH-OUT-OF-SCOPE: .*src\/otro\.mjs/);
  await rm(join(root, "src", "otro.mjs"));
  await codear(root, "export const precio = (n) => n * 1.21; // pendiente\n");
  const fallo = await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Primer intento" });
  assert.equal(fallo.status, "CODING", "una prueba roja no avanza");
  assert.equal(fallo.rounds[0].deliveries[0].test.passed, false);
  await codear(root);
  const ok = await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Aplica 1.07 en Canarias" });
  assert.equal(ok.status, "READY_TO_DEPLOY");
  assert.deepEqual(ok.rounds[0].deliveries.at(-1).changed, ["src/precio.mjs"]);
});

test("el despliegue corre el comando del proyecto sin commit ni push, y no despliega un diff distinto del probado", async (t) => {
  const { root, id, git } = await enCodigo(t, "despliegue", { deploy: 'node -e "require(\'fs\').writeFileSync(\'.Nilo/runtime/desplegado.txt\', \'ok\')"' });
  await codear(root);
  await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Aplica 1.07 en Canarias" });
  const antes = commits(git);
  // Tocado tras la prueba: lo probado ya no es lo que se desplegaría.
  await codear(root, "export const precio = (n, region) => n * (region === \"CN\" ? 1.07 : 1.2);\n");
  await assert.rejects(deployFlash({ project: root, id, agentId: "orq-1", apply: true }), /FLASH-TREE-CHANGED/);
  assert.equal((await showFlash({ project: root, id })).status, "CODING", "vuelve a entregarse");
  await codear(root);
  await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Aplica 1.07 en Canarias" });
  await assert.rejects(deployFlash({ project: root, id, agentId: "orq-1" }), /--apply/);
  const desplegado = await deployFlash({ project: root, id, agentId: "orq-1", apply: true });
  assert.equal(desplegado.status, "DEPLOYED");
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "desplegado.txt"), "utf8"), "ok");
  assert.equal(commits(git), antes, "ningún paso crea un commit");
  assert.match(git(["status", "--porcelain"]), /src\/precio\.mjs/, "el cambio sigue sin commitear");
});

test("mientras se codea, el write-gate abre las rutas del flash aunque haya otro trabajo reclamado", async (t) => {
  const { root, id } = await enCodigo(t, "gate");
  const flashes = [await showFlash({ project: root, id })];
  const claims = [{ work_item_id: "OTRA", write_set: ["docs/**"], owner: "dev-2" }];
  assert.equal(writeVerdict(null, "src/precio.mjs", root, { claims, flashes }).decision, "allow");
  assert.equal(writeVerdict(null, "src/otro.mjs", root, { claims, flashes }).decision, "deny");
  assert.equal(writeVerdict(null, "src/precio.mjs", root, { claims, flashes: [{ ...flashes[0], status: "DEPLOYED" }] }).decision, "deny",
    "desplegado, el flash ya no abre sus rutas");
});
