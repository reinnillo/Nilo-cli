import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { declareSubagentCapability, startAgentSession } from "#agents/agents";
import { CAPABILITY_IDS, EXTERNAL_CAPABILITIES } from "#agents/external-capabilities";
import { EXTERNAL_AGENTS, EXTERNAL_PROVIDERS, planExternalNeed, providersWith, runExternalAgent } from "#agents/external-agents";
import { listExternalRuns } from "#agents/external-runs";
import { externalBriefSection } from "#agents/briefs";
import { nextAction } from "#work/next";
import { addWorkItemFromSpec, getWorkItem, validateWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import { AUTHORIZE, answerQuestions, readHumanGate, requireExternalConsent } from "#work/human-gate";
import { applyUpgrade } from "#install/migrations";
import { asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const schema = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));

/** Un proyecto con la sesión del orchestrator `S-<provider>` de cada proveedor y las CLIs falsas de Codex y Claude. */
async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo need "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Need" }));
  const root = await resolveProject(created);
  await asExistingInstallation(root);
  for (const provider of ["claude", "codex"]) await startAgentSession({ project: root, provider, sessionId: `S-${provider}` });
  await declareSubagentCapability({ project: root, sessionId: "S-claude", state: "reported_available", runtime: "claude-code", evidence: ["Agent disponible"] });
  return { root, ...(await fakeClis(directory, ["codex", "claude"])) };
}

const IMAGE = { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" };

/** Una unit de diseño en `portada` que declara la necesidad dada. */
const designSpec = (needs) => ({
  goal: "Los recursos visuales de la pantalla de inicio", kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
  write_set: ["docs/portada.md"], acceptance: ["La portada tiene su imagen"], tests: [],
  placement: { initiative: "portada", initiative_purpose: "Dar a la pantalla de inicio su imagen", initiative_release: "La pantalla de inicio con su portada",
    phase: { title: "Diseño de la portada", kind: "diseno", deliverable: "La portada diseñada", exit_criteria: "Sus units terminan en DONE" },
    block: { title: "Imagen de portada", scope: ["docs/**"] } },
  ...(needs === undefined ? {} : { needs_external: needs }),
});

test("cada proveedor declara capacidades del vocabulario cerrado, y sus fortalezas salen de ellas", () => {
  for (const provider of EXTERNAL_PROVIDERS) {
    const agent = EXTERNAL_AGENTS[provider];
    assert.ok(agent.capabilities.length, provider);
    for (const capability of agent.capabilities) {
      assert.ok(CAPABILITY_IDS.includes(capability), `${provider}: ${capability}`);
      assert.ok(agent.strengths.includes(EXTERNAL_CAPABILITIES[capability].label), `${provider}: strengths deriva de ${capability}`);
    }
  }
  // Toda capacidad la tiene algún proveedor: si no, no se podría cubrir nunca.
  for (const capability of CAPABILITY_IDS) assert.ok(providersWith(capability).length, capability);
  // El schema de la unit nombra las mismas capacidades que el catálogo.
  assert.deepEqual(schema.properties.needs_external.oneOf[1].properties.capability.enum, [...CAPABILITY_IDS]);
});

test("needs_external se declara al crear la unit y se cambia o se quita con work:update; uno inválido no se escribe", async (t) => {
  const data = await project(t);
  const identity = { sessionId: "S-claude" };
  const created = await addWorkItemFromSpec({ project: data.root, spec: designSpec(IMAGE), ...identity });
  assert.deepEqual(created.needs_external, IMAGE);
  assert.equal(created.schema_version, UNIT_SCHEMA_VERSION);
  // Sin necesidad, la unit no lleva el campo.
  const plain = await addWorkItemFromSpec({ project: data.root, spec: { ...designSpec(), goal: "La guía de estilo de la pantalla de inicio",
    placement: { initiative: "portada", phase: "P-000", block: "B-000" } }, ...identity });
  assert.equal(Object.hasOwn(plain, "needs_external"), false);

  for (const bad of [{ ...IMAGE, capability: "video" }, { ...IMAGE, required: "sí" }, { ...IMAGE, purpose: "corto" }, { ...IMAGE, extra: 1 }, "imagen"]) {
    await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: { ...designSpec(bad), placement: { initiative: "portada", phase: "P-000", block: "B-000" } },
      ...identity }), /WORK-ADD-INVALID[\s\S]*needs_external/, JSON.stringify(bad));
    assert.throws(() => validateWorkItem({ ...created, needs_external: bad }), /needs_external/);
  }

  const changed = await updateWorkUnit({ project: data.root, id: created.id, spec: { needs_external: { ...IMAGE, required: false } },
    reason: "La portada puede salir sin imagen si no hay quien la genere", ...identity });
  assert.deepEqual(changed.change.fields, ["needs_external"]);
  assert.equal(changed.item.needs_external.required, false);
  const removed = await updateWorkUnit({ project: data.root, id: created.id, spec: { needs_external: null },
    reason: "La imagen ya la trae el propietario, no hace falta encargarla", ...identity });
  assert.equal((await getWorkItem(data.root, created.id)).item.needs_external, null);
  assert.deepEqual(removed.change.previous.needs_external, { ...IMAGE, required: false });
  await assert.rejects(updateWorkUnit({ project: data.root, id: created.id, spec: { needs_external: { ...IMAGE, capability: "video" } },
    reason: "Una capacidad que ningún proveedor tiene", ...identity }), /WORK-UPDATE-INVALID: .*needs_external/);
});

test("al planificar: la capacidad de la sesión no pide nada; la que no tiene pide una sola vez el permiso del primer proveedor instalado que la tiene", async (t) => {
  const data = await project(t);
  const unit = (await addWorkItemFromSpec({ project: data.root, spec: designSpec(IMAGE), sessionId: "S-claude" })).id;

  // Codex genera imágenes: una sesión de Codex la cubre con sus subagentes.
  const covered = await planExternalNeed({ project: data.root, unit, sessionId: "S-codex", env: data.env });
  assert.equal(covered.covered_by, "codex");
  assert.deepEqual((await readHumanGate(data.root, "portada")).questions, [], "no se pide nada");

  // Claude no: Nilo elige Codex, que está instalado, y deja su permiso en el gate.
  const planned = await planExternalNeed({ project: data.root, unit, sessionId: "S-claude", env: data.env });
  assert.equal(planned.provider, "codex");
  assert.equal(planned.access, "write");
  assert.deepEqual(planned.consent, { state: "pending", question_id: "Q-001" });
  assert.equal(planned.asked, "Q-001");
  const [question] = (await readHumanGate(data.root, "portada")).questions;
  assert.equal(question.key, "external-agent:codex");
  assert.equal(question.retains, false, "no retiene la unit: sólo el run");
  // Otra vez, o para otra unit de la initiative: la misma pregunta, ninguna nueva.
  const again = await planExternalNeed({ project: data.root, unit, sessionId: "S-claude", env: data.env });
  assert.equal(again.asked, undefined);
  assert.equal((await readHumanGate(data.root, "portada")).questions.length, 1);

  // Sin sesión conocida se busca entre todos; sin ninguno instalado con la capacidad, lo dice y no pregunta.
  const reading = await updateWorkUnit({ project: data.root, id: unit, spec: { needs_external: { capability: "long-context", required: false,
    purpose: "Leer los cuarenta informes de usuarios y resumir qué piden de la portada" } }, reason: "Lo que necesita es leer muchos informes", sessionId: "S-claude" });
  assert.equal(reading.item.needs_external.capability, "long-context");
  const none = await planExternalNeed({ project: data.root, unit, sessionId: "S-claude", env: data.env });
  assert.equal(none.provider, null);
  assert.deepEqual(none.unavailable.map((entry) => entry.provider), ["gemini"]);
  assert.match(none.why, /Gemini.*seguirá sin el insumo/);
  assert.equal((await readHumanGate(data.root, "portada")).questions.length, 1);
  // Una unit sin necesidad no planifica nada.
  await updateWorkUnit({ project: data.root, id: unit, spec: { needs_external: null }, reason: "Ya no necesita a otro proveedor", sessionId: "S-claude" });
  assert.equal(await planExternalNeed({ project: data.root, unit, sessionId: "S-claude", env: data.env }), null);
});

test("work:add por la CLI devuelve lo que la planificación hizo con la necesidad", async (t) => {
  const data = await project(t);
  const spec = join(data.root, ".Nilo", "work", "drafts", "portada.json");
  await mkdir(join(spec, ".."), { recursive: true });
  await writeFile(spec, JSON.stringify(designSpec(IMAGE)), "utf8");
  const run = spawnSync(process.execPath, [CLI, "work:add", "--from", spec, "--session-id", "S-claude", "--project", data.root],
    { encoding: "utf8", env: data.env });
  assert.equal(run.status, 0, run.stderr);
  const printed = JSON.parse(run.stdout);
  assert.equal(printed.external_need.provider, "codex");
  assert.equal(printed.external_need.consent.state, "pending");
});

test("una unit del schema anterior no se lee hasta upgrade, que sólo le cambia la versión", async (t) => {
  const data = await project(t);
  const created = await addWorkItemFromSpec({ project: data.root, spec: designSpec(), sessionId: "S-claude" });
  const path = join(data.root, created.path);
  const stored = JSON.parse(await readFile(path, "utf8"));
  const previous = { ...stored, schema_version: "1.5.0" };
  assert.throws(() => validateWorkItem(previous), /WORK-ITEM-SCHEMA-OUTDATED: .*upgrade --apply la lleva a 1\.6\.0/);
  await writeFile(path, `${JSON.stringify(previous, null, 2)}\n`, "utf8");
  const { adoptWorkStore } = await import("#work/store-journal");
  await adoptWorkStore(data.root);
  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(migrated, { ...stored, schema_version: UNIT_SCHEMA_VERSION });
  assert.equal((await getWorkItem(data.root, created.id)).item.schema_version, UNIT_SCHEMA_VERSION);
});

test("external:run --id liga el run a la unit: su initiative, su capacidad, su propósito como tarea y el acceso de la capacidad", async (t) => {
  const data = await project(t);
  const unit = (await addWorkItemFromSpec({ project: data.root, spec: designSpec(IMAGE), sessionId: "S-claude" })).id;
  const run = (extra) => runExternalAgent({ project: data.root, sessionId: "S-claude", id: unit, provider: "codex", env: { ...data.env, FAKE_CLI_WRITE: "portada.png" }, ...extra });
  await assert.rejects(run({ initiative: "otra" }), /EXTERNAL-INITIATIVE-MISMATCH: .*portada/);
  await assert.rejects(run({ provider: "gemini" }), /EXTERNAL-CAPABILITY-MISSING: .*image-generation.*Codex/);
  await assert.rejects(run(), /EXTERNAL-CONSENT-PENDING: .*Q-001/);
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  const result = await run();
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.work_item_id, unit);
  assert.equal(result.initiative_id, "portada");
  assert.equal(result.access, "write", "image-generation deja ficheros: el run es --write sin pedirlo");
  const seen = JSON.parse(await readFile(data.log("codex"), "utf8"));
  assert.match(seen.stdin, /La imagen de portada de la pantalla de inicio, en PNG[\s\S]*portada\/U-000/);
  const [record] = await listExternalRuns(data.root, { unit });
  assert.equal(record.work_item_id, unit);
  assert.equal(record.capability, "image-generation");
});

test("next propone el run antes de delegar el rol, retiene sólo esa unit mientras su permiso espera, y tras el run delega con lo producido", async (t) => {
  const data = await project(t);
  const unit = (await addWorkItemFromSpec({ project: data.root, spec: designSpec(IMAGE), sessionId: "S-claude" })).id;
  const step = async () => nextAction({ project: data.root, sessionId: "S-claude" });

  // Sin permiso todavía: el paso es el run, que lo pide la primera vez.
  let payload = await step();
  assert.equal(payload.next.command, `nilo external:run --session-id S-claude --id ${unit} --provider codex`);
  assert.match(payload.next.why, /primera vez Nilo pide el permiso de Codex/);
  assert.equal(payload.next.guide, "external-agents");
  assert.deepEqual(payload.external_needs.map((entry) => [entry.unit, entry.state]), [[unit, "run"]]);
  assert.ok(!(payload.launch?.units ?? []).some((entry) => entry.unit === unit), "no se delega antes del insumo");

  // Pedido el permiso: la unit queda retenida por esa pregunta; sin otro trabajo, el paso es preguntar.
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", id: unit, provider: "codex", env: data.env }), /EXTERNAL-CONSENT-PENDING/);
  payload = await step();
  assert.equal(payload.next.command, "nilo human-gate:list");
  assert.deepEqual(payload.external_needs.map((entry) => [entry.state, entry.questions]), [["consent", ["Q-001"]]]);
  // Con otra unit sin necesidad, el resto del flujo sigue: el paso es la otra.
  const other = (await addWorkItemFromSpec({ project: data.root, spec: { ...designSpec(), goal: "La guía de estilo de la pantalla de inicio",
    placement: { initiative: "portada", phase: "P-000", block: "B-000" } }, sessionId: "S-claude" })).id;
  payload = await step();
  assert.match(payload.next.command, new RegExp(`--id ${other} `));

  // Concedido, el paso de la unit vuelve a ser el run; hecho, se delega con lo producido.
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  await updateWorkUnit({ project: data.root, id: other, spec: { depends_on: [unit] }, reason: "La guía de estilo usa la imagen de portada", sessionId: "S-claude" });
  payload = await step();
  assert.equal(payload.next.command, `nilo external:run --session-id S-claude --id ${unit} --provider codex`);
  const result = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: unit, provider: "codex", env: { ...data.env, FAKE_CLI_WRITE: "portada.png" } });
  payload = await step();
  assert.match(payload.next.command, new RegExp(`--id ${unit} .*--role ui-ux`));
  assert.deepEqual(payload.next.external_input, [{ run: result.run_id, provider: "codex", capability: "image-generation", produced: result.produced,
    last_message: `.Nilo/runtime/external/${result.run_id}/last-message.md` }]);
  assert.equal(payload.external_needs, undefined, "con el run completado ya no espera nada");
});

test("el brief del rol trae los runs ligados, su estado y lo producido, con lo de un run fallido marcado partial", async (t) => {
  const data = await project(t);
  const unit = (await addWorkItemFromSpec({ project: data.root, spec: designSpec(IMAGE), sessionId: "S-claude" })).id;
  await requireExternalConsent(data.root, "portada", { provider: "codex", name: "Codex" }).catch(() => {});
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: AUTHORIZE }]);
  const failed = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: unit, provider: "codex",
    env: { ...data.env, FAKE_CLI_WRITE: "borrador.png", FAKE_CLI_EXIT: "1" } });
  const done = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: unit, provider: "codex", env: { ...data.env, FAKE_CLI_WRITE: "portada.png" } });
  const { item } = await getWorkItem(data.root, unit);
  const section = await externalBriefSection(data.root, item);
  assert.deepEqual(section.need, IMAGE);
  assert.deepEqual(section.runs.map((run) => [run.run, run.status]), [[failed.run_id, "FAILED"], [done.run_id, "COMPLETED"]]);
  assert.deepEqual(section.runs[0].produced, [{ path: failed.produced[0], partial: true }]);
  assert.deepEqual(section.runs[1].produced, [{ path: done.produced[0] }]);
});
