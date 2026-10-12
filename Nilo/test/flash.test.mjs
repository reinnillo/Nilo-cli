import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { auditFlash, briefFlash, commitFlash, deliverFlash, deployFlash, flashWritable, listFlashes, showFlash, startFlash, verifyFlash } from "#work/flash";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { nextAction } from "#work/next";
import { writeDecision } from "#work/reservations";
import { claimWorkItem } from "#work/claims";
import { executableStep } from "#agents/relay";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { createBaseSnapshot } from "#core/snapshot";
import { scmFor } from "#core/scm";

async function fixture(t, name, { scm = "git" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-flash-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Flash", scm }), { baseline: false });
  if (scm === "none") {
    await mkdir(join(created, "src"), { recursive: true });
    await writeFile(join(created, "src", "precio.mjs"), "export const precio = (n) => n * 1.21;\n", "utf8");
    await createBaseSnapshot(created);
    return { root: await resolveProject(created), git: null };
  }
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
    await assert.rejects(briefFlash({ project: root, id, ...input }), /FLASH-PATHS|WRITE-OUTSIDE-PROJECT|test|deploy/, falta);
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
async function enCodigo(t, name, brief = {}, options = {}) {
  const data = await fixture(t, name, options);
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
  await addAuthorizedWorkItem({ project: root, id: "OTRA", goal: "Trabajo normal que reserva la documentación", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const { item } = await getWorkItem(root, "OTRA");
  await claimWorkItem({ project: root, id: "OTRA", owner: "dev-2", role: item.assigned_role ?? "developer", ttlSeconds: 300 });
  const flash = await writeDecision(root, "src/precio.mjs");
  assert.equal(flash.decision, "allow");
  assert.match(flash.reason, /flash/);
  assert.equal((await writeDecision(root, "docs/otro.md")).decision, "deny", "lo reservado por otra unit no lo abre el flash");
  assert.equal(flashWritable({ ...await showFlash({ project: root, id }), status: "DEPLOYED" }, "src/precio.mjs"), false,
    "desplegado, el flash ya no abre sus rutas");
});

// X4: tras el despliegue, el planner verifica, la unit de revisión va directa
// al auditor y sólo su PASS se commitea y pushea.
async function desplegado(t, name) {
  const data = await enCodigo(t, name);
  const remote = join(data.root, "..", `${name}-remoto.git`);
  execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
  data.git(["remote", "add", "origin", remote]);
  data.git(["push", "-u", "origin", "HEAD"]);
  await codear(data.root);
  await deliverFlash({ project: data.root, id: data.id, agentId: "dev-1", summary: "Aplica 1.07 en Canarias" });
  await deployFlash({ project: data.root, id: data.id, agentId: "orq-1", apply: true });
  return { ...data, remote };
}

test("el planner verifica: con problemas vuelve al developer y, con OK, pasa al auditor sin abrir ninguna unit", async (t) => {
  const { root, id } = await desplegado(t, "verifica");
  const problemas = await verifyFlash({ project: root, id, agentId: "pla-1", verdict: "ISSUES", notes: "Falta Ceuta y Melilla, que tampoco llevan IVA peninsular" });
  assert.equal(problemas.status, "CODING");
  assert.deepEqual(problemas.rounds.at(-1), { ...problemas.rounds.at(-1), n: 2, return_to: "deploy" });
  await codear(root, "export const precio = (n, region) => n * ([\"CN\", \"CE\", \"ML\"].includes(region) ? 1.07 : 1.21);\n");
  await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Añade Ceuta y Melilla" });
  assert.equal((await deployFlash({ project: root, id, agentId: "orq-1", apply: true })).status, "DEPLOYED", "tras el planner, vuelve al planner");

  const ok = await verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien en las tres regiones" });
  assert.equal(ok.status, "IN_REVIEW");
  assert.deepEqual(ok.verifications.map((entry) => [entry.agent_id, entry.verdict]), [["pla-1", "ISSUES"], ["pla-1", "OK"]]);
  assert.ok(!Object.hasOwn(ok, "review_unit"), "la verificación vive en el registro del flash");
  assert.deepEqual(await listWorkItems(root), [], "el flash no abre una unit de revisión");
  assert.match(await readFile(join(root, ".Nilo", "work", "flash", `${id}.md`), "utf8"), /## Verificación del planner[\s\S]*pla-1: OK/);
});

test("el auditor debe ser independiente; su FAIL vuelve al developer y el redespliegue vuelve directo a él", async (t) => {
  const { root, id } = await desplegado(t, "audita");
  await verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien en Canarias" });
  await assert.rejects(auditFlash({ project: root, id, agentId: "dev-1", verdict: "PASS", notes: "Lo revisé yo mismo" }), /FLASH-AUDITOR-NOT-INDEPENDENT/);
  const fallo = await auditFlash({ project: root, id, agentId: "aud-1", verdict: "FAIL", notes: "El redondeo deja céntimos sueltos" });
  assert.equal(fallo.status, "CODING");
  assert.equal(fallo.rounds.at(-1).return_to, "auditor");
  await codear(root, "export const precio = (n, region) => Math.round(n * (region === \"CN\" ? 1.07 : 1.21) * 100) / 100;\n");
  await deliverFlash({ project: root, id, agentId: "dev-2", summary: "Redondea a céntimos" });
  assert.equal((await deployFlash({ project: root, id, agentId: "orq-1", apply: true })).status, "IN_REVIEW");
  await assert.rejects(auditFlash({ project: root, id, agentId: "dev-2", verdict: "PASS", notes: "Lo revisé yo mismo" }), /FLASH-AUDITOR-NOT-INDEPENDENT/,
    "nadie que codeó alguna ronda audita");
  assert.equal((await auditFlash({ project: root, id, agentId: "aud-1", verdict: "PASS", notes: "Correcto en las regiones y redondeo" })).status, "APPROVED");
});

test("sólo tras el PASS se commitea y pushea lo del flash, y el flash se cierra", async (t) => {
  const { root, id, git, remote } = await desplegado(t, "commit");
  await writeFile(join(root, "notas-ajenas.md"), "trabajo de otra unit sin commitear\n", "utf8");
  await assert.rejects(commitFlash({ project: root, id, agentId: "orq-1", apply: true }), /FLASH-STATE/, "sin PASS no hay commit");
  await verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien en Canarias" });
  await auditFlash({ project: root, id, agentId: "aud-1", verdict: "PASS", notes: "Correcto" });
  await assert.rejects(commitFlash({ project: root, id, agentId: "orq-1" }), /--apply/);
  const hecho = await commitFlash({ project: root, id, agentId: "orq-1", apply: true });
  assert.equal(hecho.status, "DONE");
  assert.equal(hecho.commit.pushed, true);
  const files = git(["show", "--name-only", "--format=", hecho.commit.sha]).trim().split("\n").sort();
  assert.deepEqual(files, ["src/precio.mjs"], "sólo lo que se probó y se desplegó");
  assert.match(git(["log", "-1", "--format=%b", hecho.commit.sha]), /Documento: \.Nilo\/work\/flash\/FLASH-001\.md/);
  assert.equal(git(["log", "-1", "--format=%s", hecho.commit.sha]).trim(), "fix(flash): El checkout cobra IVA peninsular en Canarias: urge… (FLASH-001)");
  assert.equal(execFileSync("git", ["--git-dir", remote, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), hecho.commit.sha);
  assert.match(git(["status", "--porcelain"]), /notas-ajenas\.md/, "lo ajeno sigue sin commitear");
  assert.deepEqual((await listFlashes({ project: root, open: true })).flashes, []);
});

// S5 (12.1.0): sin git no hay a dónde publicar; congelar lo probado cierra el flash.
test("sin git, tras el PASS el flash congela sólo lo que se probó y desplegó, y se cierra sin push", async (t) => {
  const { root, id } = await enCodigo(t, "sin-git", {}, { scm: "none" });
  const base = scmFor(root).headId();
  await codear(root);
  await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Aplica 1.07 en Canarias" });
  await deployFlash({ project: root, id, agentId: "orq-1", apply: true });
  await writeFile(join(root, "notas-ajenas.md"), "trabajo de otra unit sin congelar\n", "utf8");
  await verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien en Canarias" });
  await auditFlash({ project: root, id, agentId: "aud-1", verdict: "PASS", notes: "Correcto" });
  const hecho = await commitFlash({ project: root, id, agentId: "orq-1", apply: true });
  assert.equal(hecho.status, "DONE");
  assert.equal(hecho.commit.scm, "none");
  assert.equal(hecho.commit.pushed, false);
  assert.equal(hecho.commit.push_error, undefined);
  const scm = scmFor(root);
  assert.equal(scm.headId(), hecho.commit.sha);
  assert.deepEqual(scm.changedPaths(base, "HEAD").map((change) => change.path), ["src/precio.mjs"], "sólo lo que se probó y se desplegó");
  assert.match(scm.log(base, "HEAD")[0], /fix\(flash\): El checkout cobra IVA peninsular/);
  assert.deepEqual(scm.workingTreePaths(), ["notas-ajenas.md"], "lo ajeno sigue sin congelar");
  const documento = await readFile(join(root, ".Nilo", "work", "flash", `${id}.md`), "utf8");
  assert.match(documento, /Instantánea de Nilo `[0-9a-f]{64}` \(sin git: no hay a dónde publicar\)/);
  assert.match(documento, /Nada: el cambio quedó auditado, congelado\./);
  assert.deepEqual((await listFlashes({ project: root, open: true })).flashes, []);
});

// F1 (9.0.0): el estado de un flash vive sólo en su registro. Ningún paso crea,
// mueve ni cierra units, ni toca los árboles o el manifest del plan.
async function planSnapshot(root) {
  const work = join(root, ".Nilo", "work");
  const files = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (path !== join(work, "flash")) await walk(path); continue; }
      files[relative(work, path).replaceAll("\\", "/")] = createHash("sha256").update(await readFile(path)).digest("hex");
    }
  };
  await walk(work);
  return files;
}

test("ningún paso del flash cambia el plan: ni units, ni árboles, ni el manifest", async (t) => {
  const { root, git } = await fixture(t, "plan");
  const remote = join(root, "..", "plan-remoto.git");
  execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
  git(["remote", "add", "origin", remote]); git(["push", "-u", "origin", "HEAD"]);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-NORMAL", goal: "Trabajo normal que sigue esperando a la urgencia", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const before = await planSnapshot(root);
  const units = (await nextAction({ project: root })).open_units;
  const { id } = await startFlash({ project: root, request: "El checkout cobra IVA peninsular en Canarias: urge corregirlo hoy" });
  const version = (multiplier, regions) => `export const precio = (n, region) => Math.round(n * (${JSON.stringify(regions)}.includes(region) ? ${multiplier} : 1.21) * 100) / 100;\n`;
  const entregar = (regions, summary) => async () => { await codear(root, version(1.07, regions)); return deliverFlash({ project: root, id, agentId: "dev-1", summary }); };
  const desplegar = () => deployFlash({ project: root, id, agentId: "orq-1", apply: true });
  const pasos = [
    ["start", async () => {}],
    ["brief", () => briefFlash({ project: root, id, ...BRIEF })],
    ["deliver", entregar(["CN"], "Aplica 1.07")],
    ["deploy", desplegar],
    ["verify ISSUES", () => verifyFlash({ project: root, id, agentId: "pla-1", verdict: "ISSUES", notes: "Falta Ceuta, que tampoco lleva IVA peninsular" })],
    ["deliver", entregar(["CN", "CE"], "Añade Ceuta")],
    ["deploy", desplegar],
    ["verify OK", () => verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien" })],
    ["audit FAIL", () => auditFlash({ project: root, id, agentId: "aud-1", verdict: "FAIL", notes: "Falta Melilla" })],
    ["deliver", entregar(["CN", "CE", "ML"], "Añade Melilla")],
    ["deploy", desplegar],
    ["audit PASS", () => auditFlash({ project: root, id, agentId: "aud-1", verdict: "PASS", notes: "Correcto" })],
    ["commit", () => commitFlash({ project: root, id, agentId: "orq-1", apply: true })],
  ];
  for (const [paso, avanzar] of pasos) {
    await avanzar();
    assert.deepEqual(await planSnapshot(root), before, `${paso} no toca el plan`);
    assert.equal((await nextAction({ project: root })).open_units, units, `${paso}: el flash no suma units abiertas`);
  }
  assert.equal((await showFlash({ project: root, id })).status, "DONE");
});

// X5: un flash abierto va primero en `next`, con el paso exacto de su estado.
test("next conduce el flash abierto paso a paso antes que el resto, y el relevo lo sigue", async (t) => {
  const { root } = await fixture(t, "next");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-NORMAL", goal: "Trabajo normal que puede esperar a la urgencia", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const paso = async () => (await nextAction({ project: root })).next;
  assert.match((await paso()).command, /^nilo claim --id UNIT-NORMAL /, "sin flash, el flujo normal");
  const { id } = await startFlash({ project: root, request: "El checkout cobra IVA peninsular en Canarias: urge corregirlo hoy" });
  const esperado = [
    [/^nilo flash:brief --id FLASH-001 --agent-id ID --instruction TEXT --path PATH --test COMMAND --deploy COMMAND$/, async () => briefFlash({ project: root, id, ...BRIEF })],
    [/^nilo flash:deliver --id FLASH-001 --agent-id ID --summary TEXT$/, async () => { await codear(root); await deliverFlash({ project: root, id, agentId: "dev-1", summary: "Aplica 1.07" }); }],
    [/^nilo flash:deploy --id FLASH-001 --agent-id ID --apply$/, async () => deployFlash({ project: root, id, agentId: "orq-1", apply: true })],
    [/^nilo flash:verify --id FLASH-001 --agent-id ID --verdict OK\|ISSUES --notes TEXT$/, async () => verifyFlash({ project: root, id, agentId: "pla-1", verdict: "OK", notes: "Producción cobra bien" })],
    [/^nilo flash:audit --id FLASH-001 --agent-id ID --verdict PASS\|FAIL --notes TEXT$/, async () => auditFlash({ project: root, id, agentId: "aud-1", verdict: "PASS", notes: "Correcto" })],
    [/^nilo flash:commit --id FLASH-001 --agent-id ID --apply$/, null],
  ];
  for (const [command, avanzar] of esperado) {
    const payload = await nextAction({ project: root });
    assert.match(payload.next.command, command);
    assert.equal(payload.next.guide, "flash");
    assert.ok(!payload.next.owner_decision, "ningún paso del flash espera al propietario");
    assert.equal(executableStep(payload).ok, true);
    assert.equal(payload.flash.id, "FLASH-001");
    if (avanzar) await avanzar();
  }
});

test("un id de flash mal formado dice qué formato espera", async () => {
  const { showFlash } = await import("#work/flash");
  await assert.rejects(showFlash({ project: ".", id: "FLASH-1" }), /formato inválido: FLASH-1 \(esperado: FLASH- seguido de al menos 3 dígitos \(FLASH-001\)\)/);
});
