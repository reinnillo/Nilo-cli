import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { externalInvocation, planExternalNeed, runExternalAgent } from "#agents/external-agents";
import { externalNeedStep } from "#agents/external-need";
import { listExternalRuns, readExternalRun, writeExternalRun } from "#agents/external-runs";
import { AUTHORIZE, DENY, answerQuestions, readHumanGate } from "#work/human-gate";
import { addWorkItemFromSpec } from "#work/work-items";
import { technicalFragments } from "#core/plain-language";
import { asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

const IMAGE = { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" };

/** Un proyecto con dos initiatives (`portada` y `logo`), una unit que necesita imágenes en cada una, y una máquina donde el sandbox de Codex no arranca. */
async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo unconfined "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Unconfined" }));
  const root = await resolveProject(created);
  await asExistingInstallation(root);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  const units = {};
  for (const initiative of ["portada", "logo"]) {
    units[initiative] = (await addWorkItemFromSpec({ project: root, sessionId: "S-claude", spec: {
      goal: `Los recursos visuales de ${initiative}`, kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
      write_set: [`docs/${initiative}.md`], acceptance: ["Tiene su imagen"], tests: [], needs_external: IMAGE,
      placement: { initiative, initiative_purpose: `Dar a ${initiative} su imagen`, initiative_release: `${initiative} con su imagen`,
        phase: { title: "Diseño", kind: "diseno", deliverable: "El diseño", exit_criteria: "Sus units terminan en DONE" },
        block: { title: "Imagen", scope: ["docs/**"] } } } })).id;
  }
  const clis = await fakeClis(directory, ["codex", "claude"]);
  const broken = { ...clis.env, FAKE_CLI_SANDBOX_EXIT: "1" };
  const run = (initiative, env = {}) => runExternalAgent({ project: root, sessionId: "S-claude", id: units[initiative], provider: "codex",
    env: { ...broken, FAKE_CLI_WRITE: "imagen.png", ...env } });
  return { root, units, broken, run, ...clis };
}

test("sin la autorización no hay run sin aislamiento: Nilo la pide en palabras corrientes, junto con el permiso, y otra initiative la vuelve a pedir", async (t) => {
  const data = await project(t);
  await assert.rejects(data.run("portada"), /EXTERNAL-CONFINEMENT-UNAVAILABLE: .*Human-Gate \(Q-001, Q-002\)/s);
  assert.deepEqual(await listExternalRuns(data.root), []);
  const [unconfined, consent] = (await readHumanGate(data.root, "portada")).questions;
  assert.equal(unconfined.key, "external-agent-unconfined:codex");
  assert.equal(unconfined.retains, false);
  assert.equal(consent.key, "external-agent:codex");
  // Lo que lee el propietario dice el riesgo y la otra salida, sin términos técnicos.
  assert.match(unconfined.question, /podría escribir en todo el proyecto y en el resto de la máquina.*quien administra la máquina.*\?$/);
  assert.deepEqual([unconfined.header, unconfined.question].flatMap(technicalFragments), []);
  // Sólo con el permiso del proveedor no basta.
  await answerQuestions(data.root, "portada", [{ question_id: "Q-002", choice: AUTHORIZE }]);
  await assert.rejects(data.run("portada"), /EXTERNAL-CONFINEMENT-UNAVAILABLE: .*Human-Gate \(Q-001\)/s);

  // Concedida, la invocación y el registro lo declaran, y la instrucción le pone el límite.
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  const result = await data.run("portada");
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.confinement, "none");
  assert.match(result.note, /corrió sin aislamiento, con la autorización Q-001/);
  const seen = JSON.parse(await readFile(data.log("codex"), "utf8"));
  assert.deepEqual(seen.args.slice(seen.args.indexOf("--sandbox"), seen.args.indexOf("--sandbox") + 2), ["--sandbox", "danger-full-access"]);
  assert.match(seen.stdin, /Trabajas sin aislamiento en esta máquina/);
  const record = await readExternalRun(data.root, result.run_id);
  assert.equal(record.confinement, "none");
  assert.equal(record.unconfined.question_id, "Q-001");

  // Vale sólo en su initiative: otra la vuelve a pedir.
  await assert.rejects(data.run("logo"), /EXTERNAL-CONFINEMENT-UNAVAILABLE: .*Human-Gate \(Q-001, Q-002\)/s);
  assert.equal((await readHumanGate(data.root, "logo")).questions[0].key, "external-agent-unconfined:codex");
  // Con el sandbox sano no se pide nada de esto.
  assert.equal((await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.units.logo, provider: "codex",
    env: { ...data.env, FAKE_CLI_WRITE: "imagen.png" } }).catch((error) => error.message)).match(/EXTERNAL-CONSENT-PENDING/) !== null, true);
  assert.equal((await readHumanGate(data.root, "logo")).questions.length, 2, "ninguna pregunta nueva");
});

test("denegada, el proveedor no se usa en esa initiative, y next no lo propone", async (t) => {
  const data = await project(t);
  await assert.rejects(data.run("portada"), /EXTERNAL-CONFINEMENT-UNAVAILABLE/);
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: DENY }, { question_id: "Q-002", choice: AUTHORIZE }]);
  await assert.rejects(data.run("portada"), /no autorizó correr sin aislamiento \(Q-001\): Codex no se usa en portada/);
  const step = await externalNeedStep(data.root, { item: { id: data.units.portada, status: "READY", needs_external: IMAGE }, initiative: "portada",
    sessionProvider: "claude", sessionId: "S-claude" });
  assert.equal(step.state, "wait");
  assert.match(step.why, /aislamiento no arranca en esta máquina y el propietario no autorizó correr sin él \(Q-001\)/);
});

test("al planificar, si el sandbox del proveedor elegido no arranca, la autorización va en el mismo lote que su permiso", async (t) => {
  const data = await project(t);
  const planned = await planExternalNeed({ project: data.root, unit: data.units.portada, sessionId: "S-claude", env: data.broken });
  assert.equal(planned.provider, "codex");
  assert.deepEqual(planned.unconfined, { state: "pending", question_id: "Q-001" });
  assert.deepEqual(planned.consent, { state: "pending", question_id: "Q-002" });
  assert.equal(planned.asked, "Q-001, Q-002");
  // next retiene la unit por las dos preguntas.
  const step = await externalNeedStep(data.root, { item: { id: data.units.portada, status: "READY", needs_external: IMAGE }, initiative: "portada",
    sessionProvider: "claude", sessionId: "S-claude" });
  assert.deepEqual([step.state, step.questions], ["consent", ["Q-001", "Q-002"]]);
});

test("reanudar sin aislamiento usa el mismo modo, y una CLI sin modo sin aislamiento no lo inventa", async (t) => {
  const data = await project(t);
  const runDirectory = join(data.root, ".Nilo", "runtime", "external", "ext-u1-abc123");
  const resumed = externalInvocation("codex", "write", { root: data.root, runDirectory, resume: true, unconfined: true, providerSession: "0199cccc-1111-7222-8333-444455556666" });
  assert.deepEqual(resumed.args.slice(0, 6), ["exec", "resume", "--skip-git-repo-check", "--json", "-c", "sandbox_mode=danger-full-access"]);
  assert.equal(resumed.confinement, "none");
  assert.throws(() => externalInvocation("claude", "write", { root: data.root, runDirectory, unconfined: true }), /EXTERNAL-UNCONFINED-UNSUPPORTED/);
  assert.deepEqual(externalInvocation("codex", "write", { root: data.root, runDirectory }).args.slice(5, 7), ["--sandbox", "workspace-write"]);
  // Un run sin aislamiento cortado se reanuda: external:run vuelve a exigir la autorización, que sigue concedida.
  await assert.rejects(data.run("portada"), /EXTERNAL-CONFINEMENT-UNAVAILABLE/);
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: AUTHORIZE }, { question_id: "Q-002", choice: AUTHORIZE }]);
  const cut = { schema_version: "1.0.0", run_id: "ext-u2-abc123", provider: "codex", initiative_id: "portada", work_item_id: data.units.portada,
    capability: "image-generation", access: "write", status: "INTERRUPTED", started_at: new Date().toISOString(), produced: [],
    provider_session: "0199cccc-1111-7222-8333-444455556666", out: ".Nilo/runtime/external/ext-u2-abc123/out", confinement: "none" };
  await writeExternalRun(data.root, cut);
  const again = await runExternalAgent({ project: data.root, sessionId: "S-claude", resume: cut.run_id, env: { ...data.broken, FAKE_CLI_WRITE: "imagen.png" } });
  assert.equal(again.status, "COMPLETED");
  assert.equal(again.confinement, "none");
  assert.ok(JSON.parse(await readFile(data.log("codex"), "utf8")).args.includes("sandbox_mode=danger-full-access"));
});
