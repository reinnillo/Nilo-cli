import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { setModelProfile } from "#agents/model-profile";
import { roleBrief } from "#agents/briefs";
import { launchMemory } from "#agents/memory-delivery";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { MEMORY_DIRECTORY, adoptProviderNote, compactMemorySnapshot, markStaleMemory, memoryCuration, memorySnapshot, memoryStatus, parseMemoryEntry, renderMemoryEntry, showMemory, writeMemory } from "#knowledge/memory";
import { finishMemoryReview, prepareMemoryReview } from "#knowledge/memory-maintenance";
import { NORMS_MAX_BYTES, deadPaths } from "#knowledge/norm-entries";
import { appsWithoutNorm, normOfferPayload } from "#work/norm-offer";
import { applyNextEffects, compactNext, nextAction, nextDecision } from "#work/next";
import { blockOf } from "#work/blocks";
import { claimBlock, claimWorkItem, releaseClaim } from "#work/claims";
import { technicalFragments } from "#core/plain-language";
import { projectTree } from "#core/project-boundary";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * NP1 (1.8.3): la norma de una app o de una marca dice qué rutas rige, y llega entera a quien escribe en ellas. Hasta 1.8.2
 * la memoria sólo sabía de qué documento salía: nadie escribe ese documento al hacer una pantalla, así que en el encargo
 * compacto quedaba, como mucho, su nombre.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-normas-${process.pid}`);

const FILES = {
  "apps/tienda/package.json": '{"name":"tienda"}\n', "apps/tienda/DESIGN.md": "# Tienda\nVerde y serif.\n", "apps/tienda/src/pages/caja.jsx": "export const Caja = 1;\n",
  "apps/tienda/src/marcas/acme/portada.jsx": "export const Portada = 1;\n", "apps/tienda/src/pago.mjs": "export const pago = 1;\n", "apps/panel/package.json": '{"name":"panel"}\n', "apps/panel/src/inicio.jsx": "export const Inicio = 1;\n",
};
const APP = { name: "tienda-diseno", type: "feedback", description: "cómo es la tienda y cómo se ve", body: "Verde y con serifa.\n\nNunca se enseña el coste interno.", paths: ["apps/tienda/DESIGN.md"], appliesTo: ["apps/tienda"] };
const CAJA = ["apps/tienda/src/pages/caja.jsx"];

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-normas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), text, "utf8");
  }
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Normas" }));
  const git = (...args) => execFileSync("git", args, { cwd: created, stdio: "ignore" });
  git("init"); git("config", "user.email", "h@e.invalid"); git("config", "user.name", "H"); git("add", "."); git("commit", "-m", "base");
  return resolveProject(created);
}
const guardar = (root, entry) => writeMemory({ project: root, ...entry });
const encargo = (root, options = {}) => launchMemory(root, { compact: true, objective: "Rehacer el resumen del pago", writePaths: CAJA, ...options });
const pantalla = (root, id, { paths = CAJA, ...options } = {}) => addAuthorizedWorkItem({ project: root, id, goal: "Rehacer el resumen del pago", risk: "low", kind: "code", assignedRole: "ui-ux",
  readSet: ["apps/tienda/src/**"], writeSet: paths, acceptance: ["Se ve el resumen"], tests: ["node --version"], visual: true,
  codeUnit: { id, title: "Resumen del pago", objective: { outcome: "La caja enseña el resumen", non_goals: [] },
    scope: { read_paths: ["apps/tienda/src/**"], write_paths: paths, forbidden_paths: [], max_files_changed: 2 },
    contract: { inputs: [], outputs: ["El resumen"], invariants: ["El total no cambia"], edge_cases: [] },
    implementation_guidance: { required: [], forbidden: [], references: [] },
    acceptance: { checks: ["Se ve el resumen"], test_command: "node --version" } }, ...options });

test("la norma de una app llega entera al encargo que escribe en ella, con la memoria compacta y con la entera", async (t) => {
  const root = await proyecto(t);
  await guardar(root, APP);
  await pantalla(root, "W-0001");
  await pantalla(root, "W-0002");
  for (const [unit, launchMemoryMode] of [["W-0001", "compact"], ["W-0002", "full"]]) {
    await setModelProfile({ project: root, launchMemory: launchMemoryMode });
    await startAgentSession({ project: root, provider: "claude", sessionId: `S-${unit}` });
    const delegation = await createDelegation({ project: root, sessionId: `S-${unit}`, id: unit, role: "ui-ux", agentId: `ux-${unit}`, objective: "Rehacer el resumen del pago" });
    assert.match(delegation.launch_prompt, /Verde y con serifa\.\n\nNunca se enseña el coste interno\./, `${launchMemoryMode}: entera`);
    assert.match(delegation.launch_prompt, /\]\(tienda-diseno\.md\)/, "con su fichero, por el que se mide");
    assert.deepEqual(delegation.memory_delivery.norms, ["tienda-diseno"]);
    assert.ok(delegation.read_set.includes("apps/tienda/DESIGN.md"), "su documento se puede leer");
    assert.equal(delegation.memory_delivery.omitted?.includes("tienda-diseno") ?? false, false, "lo entregado no se nombra como omitido");
    const schema = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8")).properties.memory_delivery;
    for (const key of Object.keys(delegation.memory_delivery)) assert.ok(schema.properties[key], `${key} está en el esquema`);
  }
});

test("los briefs de quien escribe, audita y depura nombran la norma y su documento, los de la ronda", async (t) => {
  const root = await proyecto(t);
  await guardar(root, APP);
  await pantalla(root, "W-0001");
  await startCodeRun({ project: root, workItemId: "W-0001" });
  // Lo que se fijó al abrir la ronda no cambia con ella abierta: la huella del prompt es la de lo que recibió.
  await guardar(root, { ...APP, name: "otra-norma", description: "otra norma posterior" });
  const writer = await roleBrief({ project: root, role: "ui-ux", id: "W-0001" });
  assert.match(writer.prompt, /- tienda-diseno: apps\/tienda\/DESIGN\.md/);
  assert.doesNotMatch(writer.prompt, /otra-norma/);
  const debug = await roleBrief({ project: root, role: "debugger", id: "W-0001" });
  assert.deepEqual(debug.norms.apply, [{ name: "tienda-diseno", documents: ["apps/tienda/DESIGN.md"] }]);
  const audit = await roleBrief({ project: root, role: "auditor", id: "W-0001", budget: 1 });
  assert.deepEqual(audit.norms.apply, debug.norms.apply, "no se recorta por presupuesto");
});

test("a quien audita un bloque le llega entera la norma de lo que escribió", async (t) => {
  const root = await proyecto(t);
  await guardar(root, APP);
  await pantalla(root, "W-0001", { risk: "high", assignedRole: "developer", visual: false, paths: ["apps/tienda/src/pago.mjs"] });
  await startCodeRun({ project: root, workItemId: "W-0001" });
  const { session_id: sessionId } = await startAgentSession({ project: root, provider: "claude", sessionId: "S-AUDITA" });
  const claim = await claimWorkItem({ project: root, id: "W-0001", owner: "dev-1", role: "developer", ttlSeconds: 900 });
  const writer = await createDelegation({ project: root, sessionId, id: "W-0001", role: "developer", agentId: "dev-1", objective: "Rehacer el resumen del pago" });
  await writeFile(join(root, "apps/tienda/src/pago.mjs"), "export const pago = 2;\n", "utf8");
  await recordDeveloperRound({ project: root, id: "W-0001", agentId: "dev-1", claimId: claim.claim_id, delegationId: writer.delegation_id,
    response: { summary: "La caja enseña el resumen del pago", files_changed: ["apps/tienda/src/pago.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  await releaseClaim({ project: root, id: "W-0001", claimId: claim.claim_id, owner: "dev-1" }).catch(() => {});
  const block = (await blockOf(root, "W-0001")).ref;
  await claimBlock({ project: root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  const audit = await createDelegation({ project: root, sessionId, block, role: "auditor", agentId: "aud-1", objective: "Auditar la caja" });
  assert.match(audit.launch_prompt, /Nunca se enseña el coste interno/);
  assert.ok(audit.read_set.includes("apps/tienda/DESIGN.md"));
});

test("con app y marca llegan las dos, de la general a la concreta; la de otra carpeta, no", async (t) => {
  const root = await proyecto(t);
  await guardar(root, { ...APP, name: "acme", description: "la marca Acme", body: "Acme es roja.", appliesTo: ["apps/tienda/src/marcas/acme/**"], paths: [] });
  await guardar(root, APP);
  await guardar(root, { ...APP, name: "panel-diseno", description: "cómo es el panel", body: "El panel es gris.", appliesTo: ["apps/panel"], paths: [] });
  const { context, delivery } = await encargo(root, { writePaths: ["apps/tienda/src/marcas/acme/portada.jsx"] });
  assert.deepEqual(delivery.norms, ["tienda-diseno", "acme"]);
  assert.ok(context.indexOf("Verde y con serifa") < context.indexOf("Acme es roja"));
  assert.doesNotMatch(context, /El panel es gris/);
  assert.deepEqual((await encargo(root)).delivery.norms, ["tienda-diseno"], "la marca no rige toda la app");
});

test("una pantalla de varias marcas recibe la norma de la app y la de la marca que nombra el encargo", async (t) => {
  const root = await proyecto(t);
  await guardar(root, { ...APP, body: "Verde. Sus marcas: marca-acme-diseno y [[marca-globex-diseno]]." });
  for (const brand of ["acme", "globex"]) await guardar(root, { ...APP, name: `marca-${brand}-diseno`, description: `la marca ${brand}`, body: `Así es ${brand}.`, paths: [], appliesTo: undefined, topic: "marcas" });
  assert.deepEqual((await encargo(root, { objective: "El resumen del pago con la marca Globex" })).delivery.norms, ["tienda-diseno", "marca-globex-diseno"]);
  assert.deepEqual((await encargo(root, { goals: ["El resumen de ACME"] })).delivery.norms, ["tienda-diseno", "marca-acme-diseno"]);
  assert.deepEqual((await encargo(root, { objective: "El diseño de la marca" })).delivery.norms, ["tienda-diseno"], "lo que comparten sus nombres no elige ninguna");
});

test("las normas no pasan de su tope: caben las concretas y las demás se nombran con la orden para leerlas", async (t) => {
  const root = await proyecto(t);
  const largo = (texto) => `${texto} ${"detalle ".repeat(260)}`;
  await guardar(root, { ...APP, body: largo("GENERAL") });
  await guardar(root, { ...APP, name: "paginas", description: "las páginas de la tienda", body: largo("CONCRETA"), appliesTo: ["apps/tienda/src/pages"] });
  const con = await encargo(root);
  const sin = await launchMemory(root, { compact: true, objective: "Rehacer el resumen del pago", writePaths: ["apps/panel/src/inicio.jsx"] });
  assert.match(con.context, /CONCRETA/);
  assert.doesNotMatch(con.context, /GENERAL/);
  assert.match(con.context, /nilo memory:show NOMBRE`: tienda-diseno/);
  assert.deepEqual(con.delivery.norms, ["tienda-diseno", "paginas"]);
  assert.equal(sin.delivery.norms, undefined);
  const norms = con.context.slice(con.context.indexOf("## Normas"));
  assert.ok(Buffer.byteLength(norms.split("\n\nMemoria relacionada")[0], "utf8") <= NORMS_MAX_BYTES);
  await assert.rejects(guardar(root, { ...APP, name: "enorme", description: "una que nunca cabría", body: "x".repeat(NORMS_MAX_BYTES) }), /MEMORY-NORM-TOO-LONG/);
});

test("una norma de unas rutas no la paga toda sesión; la del proyecto entero y la fijada, sí", async (t) => {
  const root = await proyecto(t);
  await guardar(root, APP);
  await guardar(root, { ...APP, name: "de-todos", description: "regla de todo el proyecto", appliesTo: ["."] });
  await guardar(root, { ...APP, name: "fijada", description: "norma fijada en la vista", core: true });
  const { context } = await memorySnapshot(root);
  assert.doesNotMatch(context, /- tienda-diseno/);
  assert.match(context, /- de-todos/);
  assert.match(context, /- fijada/);
});

test("una entrada sin rutas se lee, se guarda y se entrega como hasta ahora", async (t) => {
  const root = await proyecto(t);
  const before = "---\nname: antigua\ndescription: \"regla de 1.8.2\"\nmetadata:\n  type: feedback\n  updated: \"2026-12-01\"\n---\n\nTal cual.\n";
  const entry = parseMemoryEntry(before, "antigua.md");
  assert.equal("applies_to" in entry, false);
  assert.equal(renderMemoryEntry(entry), before);
  await writeFile(join(root, MEMORY_DIRECTORY, "antigua.md"), before, "utf8");
  const { delivery, context } = await encargo(root);
  assert.equal(delivery.norms, undefined);
  assert.doesNotMatch(context, /Tal cual/);
  assert.ok((await compactMemorySnapshot(root)).omitted.includes("antigua"), "sigue en la vista de toda sesión");
});

test("las rutas se guardan con una sola forma, se conservan al reescribir y se quitan con none", async (t) => {
  const root = await proyecto(t);
  const rutas = async () => (await showMemory({ project: root, names: [APP.name] })).entries[0].applies_to;
  await guardar(root, { ...APP, appliesTo: ["./apps\\tienda/", "apps/tienda", "apps/panel/**/*.jsx"] });
  assert.deepEqual(await rutas(), ["apps/tienda", "apps/panel/**/*.jsx"]);
  assert.deepEqual((await memoryStatus({ project: root })).entries.find((entry) => entry.name === APP.name).applies_to, await rutas());
  await guardar(root, { ...APP, appliesTo: undefined, body: "Ahora azul." });
  assert.deepEqual(await rutas(), ["apps/tienda", "apps/panel/**/*.jsx"]);
  // Claude la reescribe con sus herramientas, sin repetir lo que no conoce.
  await writeFile(join(root, MEMORY_DIRECTORY, `${APP.name}.md`), `---\nname: ${APP.name}\ndescription: ${APP.description}\nmetadata:\n  type: feedback\n---\n\nMorada.\n`, "utf8");
  await adoptProviderNote(root, `${APP.name}.md`);
  assert.deepEqual(await rutas(), ["apps/tienda", "apps/panel/**/*.jsx"]);
  await guardar(root, { ...APP, appliesTo: ["none"] });
  assert.equal(await rutas(), undefined);
  for (const wrong of ["../fuera", "/etc", "C:\\otra", "apps/../..", ".Nilo/work"]) await assert.rejects(guardar(root, { ...APP, appliesTo: [wrong] }), /MEMORY-APPLIES-TO-INVALID/, wrong);
  await assert.rejects(guardar(root, { ...APP, appliesTo: ["none", "apps/tienda"] }), /MEMORY-APPLIES-TO-INVALID/);
});

test("si cambia su documento, el encargo lo dice; si sus rutas se quedan sin ficheros, next pide revisarla", async (t) => {
  const root = await proyecto(t);
  await guardar(root, APP);
  assert.equal(await memoryCuration(root), null);
  await writeFile(join(root, "apps/tienda/DESIGN.md"), "# Tienda\nAhora azul.\n", "utf8");
  assert.match((await encargo(root)).context, /OJO: apps\/tienda\/DESIGN\.md cambió/);
  await markStaleMemory(root, ["apps/tienda/DESIGN.md"]);
  assert.match((await encargo(root)).context, /OJO: apps\/tienda\/DESIGN\.md cambió/, "también marcada");
  await guardar(root, APP);
  assert.doesNotMatch((await encargo(root)).context, /OJO/);
  await rename(join(root, "apps/tienda"), join(root, "apps/comercio"));
  const curation = await memoryCuration(root);
  assert.deepEqual(curation.ungoverned, [{ name: APP.name, paths: ["apps/tienda"] }]);
  assert.match(curation.step.why, /--applies-to/);
});

test("la revisión no funde dos normas que rigen rutas distintas, aunque las juzguen iguales", async (t) => {
  const root = await proyecto(t);
  const body = "Los importes van con dos decimales y su moneda, alineados a la derecha.";
  for (const [name, path] of [["importes-tienda", "apps/tienda"], ["importes-panel", "apps/panel"]]) await guardar(root, { ...APP, name, description: `los importes de ${name} con dos decimales`, body, paths: [], appliesTo: [path] });
  const review = await prepareMemoryReview({ project: root });
  assert.equal(review.candidates.length, 1);
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Dicen lo mismo" }] } });
  assert.equal(result.merges.length, 0);
  assert.equal(result.doubts[0].decision, "uncertain");
});

test("una ruta rige ficheros si es una carpeta con alguno, un fichero o un patrón que casa", async (t) => {
  const root = await proyecto(t);
  assert.deepEqual(await deadPaths(root, ["**", "apps/tienda", "apps/tienda/DESIGN.md", "apps/*/src/**/*.jsx", "apps/tienda/DESIGN.md/nada", "apps/*/src/**/*.vue", "otra"]),
    ["apps/tienda/DESIGN.md/nada", "apps/*/src/**/*.vue", "otra"]);
});

test("la norma de una carpeta que aún no existe se guarda con un aviso y no se reclama cada día", async (t) => {
  const root = await proyecto(t);
  const saved = await guardar(root, { ...APP, appliesTo: ["apps/nueva"] });
  assert.deepEqual(saved.applies_pending.paths, ["apps/nueva"]);
  assert.equal(await memoryCuration(root), null);
  assert.deepEqual((await encargo(root, { writePaths: ["apps/nueva/src/inicio.jsx"] })).delivery.norms, [APP.name], "rige lo primero que se escribe en ella");
});

test("next ofrece una sola vez preparar la norma de cada app con pantallas por hacer, sin parar el trabajo", async (t) => {
  const root = await proyecto(t);
  const session = (await startAgentSession({ project: root, provider: "claude", sessionId: "S-OFERTA" })).session_id;
  const deliver = async () => {
    const { payload, effects } = await nextDecision({ project: root, sessionId: session });
    await applyNextEffects(root, effects);
    return payload;
  };
  assert.equal((await deliver()).norm_offer, undefined, "sin pantallas que hacer, nada");
  await pantalla(root, "W-0001");
  assert.equal((await nextAction({ project: root, sessionId: session, agentId: "dev-1" })).norm_offer, undefined, "a un subagente no");
  assert.ok((await nextAction({ project: root, sessionId: session })).norm_offer, "leer no la consume");
  const offered = await deliver();
  assert.deepEqual(offered.norm_offer.apps, ["apps/tienda"], "sólo la app de esas pantallas");
  assert.deepEqual(technicalFragments(offered.norm_offer.question), [], "en palabras de todos los días");
  assert.equal(offered.active?.unit_id ?? offered.next.unit_id ?? "W-0001", "W-0001");
  assert.ok(offered.next.command, "va junto al paso");
  assert.ok(JSON.stringify(compactNext(offered)).includes("norm_offer"), "llega en la compacta");
  assert.equal((await deliver()).norm_offer, undefined, "una sola vez: no contestar o decir que no vale igual");
});

test("no se ofrece la norma de una app que ya la tiene, ni por trabajo que no es de pantallas", async (t) => {
  const root = await proyecto(t);
  const tree = () => projectTree(root);
  const item = { visual: true, write_set: CAJA };
  assert.deepEqual(await appsWithoutNorm(root, { open: [item], tree }), ["apps/tienda"]);
  assert.deepEqual(await appsWithoutNorm(root, { open: [{ ...item, visual: false, assigned_role: "developer" }], tree }), []);
  assert.deepEqual(await appsWithoutNorm(root, { open: [{ assigned_role: "ui-ux", write_set: ["apps/panel/src/inicio.jsx"] }, item], tree }), ["apps/panel", "apps/tienda"]);
  // Lo que comparten todas las apps (una misma carcasa) no dice cómo es ninguna: la suya se ofrece igual, también a una app nueva.
  for (const shared of ["apps", "apps/*", "**/*.jsx"]) {
    await guardar(root, { ...APP, name: "carcasa", description: "la carcasa común de las apps", body: "Barra, menú y paneles comunes.", paths: [], appliesTo: [shared] });
    assert.deepEqual(await appsWithoutNorm(root, { open: [item], tree }), ["apps/tienda"], shared);
  }
  await guardar(root, APP);
  assert.deepEqual(await appsWithoutNorm(root, { open: [item], tree }), []);
  assert.deepEqual((await encargo(root)).delivery.norms, ["carcasa", "tienda-diseno"], "y el encargo lleva las dos");
  assert.deepEqual((await encargo(root, { writePaths: ["apps/nueva/src/inicio.jsx"] })).delivery.norms, ["carcasa"], "una app nueva nace con la común");
  assert.deepEqual(technicalFragments(normOfferPayload(["."]).question), []);
});
