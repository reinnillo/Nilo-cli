import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { declareSubagentCapability, startAgentSession } from "#agents/agents";
import { externalInvocation, runExternalAgent } from "#agents/external-agents";
import { externalNeedStep, unitRunsStep } from "#agents/external-need";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { providerStatePath } from "#agents/external-providers";
import { AUTHORIZE, DENY, addQuestions, answerQuestions, externalConsentKey } from "#work/human-gate";
import { addWorkItemFromSpec, getWorkItem } from "#work/work-items";
import { nextAction } from "#work/next";
import { asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

const IMAGE = { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" };
const REVIEW = { capability: "code-review", required: true, purpose: "Una segunda opinión sobre el diseño de la portada" };

async function project(t, needs = IMAGE) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cuts "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Cuts" }));
  const root = await resolveProject(created);
  await asExistingInstallation(root);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  await declareSubagentCapability({ project: root, sessionId: "S-claude", state: "reported_available", runtime: "claude-code", evidence: ["Agent disponible"] });
  const unit = (await addWorkItemFromSpec({ project: root, sessionId: "S-claude", spec: {
    goal: "Los recursos visuales de la pantalla de inicio", kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
    write_set: ["docs/portada.md"], acceptance: ["La portada tiene su imagen"], tests: [], needs_external: needs,
    placement: { initiative: "portada", stream: { id: "portada", title: "Pedido de portada" }, initiative_purpose: "Dar a la pantalla de inicio su imagen", initiative_release: "La pantalla de inicio con su portada",
      phase: { title: "Diseño de la portada", kind: "diseno", deliverable: "La portada diseñada", exit_criteria: "Sus units terminan en DONE" },
      block: { title: "Imagen de portada", scope: ["docs/**"] } } } })).id;
  // La decisión permanente del propietario concede el permiso (E3, 22.5.0); un «no» es el que dio antes en la initiative, y se respeta.
  const consent = async (provider, choice = AUTHORIZE) => {
    if (choice === AUTHORIZE) return;
    const gate = await addQuestions(root, "portada", [{ kind: "authorization", key: externalConsentKey(provider), retains: false, header: `Usar ${provider}`,
      question: `¿Autorizas que en esta iniciativa se use tu cuenta de ${provider}?` }], { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
    await answerQuestions(root, "portada", [{ question_id: gate.questions.at(-1).id, choice }]);
  };
  let sequence = 0;
  /** Un run de la unit con su final, sin lanzar nada: los minutos dicen cuánto hace que empezó. */
  const record = async (provider, status, extra = {}) => {
    sequence += 1;
    const run = { schema_version: "1.0.0", run_id: `ext-r${sequence}-abc12${sequence}`, provider, initiative_id: "portada", work_item_id: unit,
      capability: (await getWorkItem(root, unit)).item.needs_external.capability, access: "write", status,
      started_at: new Date(Date.now() - (10 - sequence) * 60_000).toISOString(), produced: [], provider_session: null, ...extra };
    run.out = `.Nilo/runtime/external/${run.run_id}/out`;
    await writeExternalRun(root, run);
    return run;
  };
  const step = (sessionProvider = "claude") => externalNeedStep(root, { item: { id: unit, status: "READY", needs_external: needs },
    initiative: "portada", sessionProvider, sessionId: "S-claude" });
  return { root, unit, consent, record, step, ...(await fakeClis(directory, ["codex", "claude"])) };
}

const pauseProvider = (root, provider, pause) => writeJsonAtomic(providerStatePath(root, provider), { provider, account: "default", pause });

test("1 y 2: un run completado deja seguir al rol; uno cortado con la sesión guardada se reanuda; sin sesión o tras un fallo, se lanza de nuevo", async (t) => {
  const data = await project(t);
  await data.consent("codex");
  assert.equal((await data.step()).state, "run");
  const failed = await data.record("codex", "FAILED");
  const again = await data.step();
  assert.equal(again.state, "run");
  assert.match(again.step.why, new RegExp(`${failed.run_id} terminó FAILED sin sesión que reanudar: se lanza de nuevo`));
  const cut = await data.record("codex", "INTERRUPTED", { provider_session: "0199bbbb-1111-7222-8333-444455556666" });
  const resume = await data.step();
  assert.equal(resume.state, "resume");
  assert.equal(resume.step.command, `nilo external:run --session-id S-claude --resume ${cut.run_id}`);
  await data.record("codex", "COMPLETED");
  assert.equal(await data.step(), null, "con un run completado, el rol se delega con el insumo");
});

test("la reanudación continúa la sesión del proveedor en el mismo out/, y un run nuevo nombra los borradores de los anteriores", async (t) => {
  const data = await project(t);
  await data.consent("codex");
  const cut = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex",
    env: { ...data.env, FAKE_CLI_WRITE: "boceto.png", FAKE_CLI_ERROR: "unavailable" } });
  assert.equal(cut.status, "UNAVAILABLE");
  assert.equal(cut.partial, true);
  const resumed = await runExternalAgent({ project: data.root, sessionId: "S-claude", resume: cut.run_id, env: { ...data.env, FAKE_CLI_WRITE: "portada.png" } });
  assert.equal(resumed.status, "COMPLETED");
  assert.equal(resumed.resumed_from, cut.run_id);
  assert.equal(resumed.work_item_id, data.unit);
  const seen = JSON.parse(await readFile(data.log("codex"), "utf8"));
  assert.deepEqual(seen.args.slice(0, 6), ["exec", "resume", "--skip-git-repo-check", "--json", "-c", "sandbox_mode=workspace-write"]);
  assert.deepEqual(seen.args.slice(-2), [cut.provider_session, "-"]);
  assert.match(seen.stdin, new RegExp(`Continúa la tarea que quedó a medias .*${cut.run_id} terminó UNAVAILABLE`));
  const out = `.Nilo/runtime/external/${cut.run_id}/out`;
  assert.deepEqual(resumed.produced, [`${out}/boceto.png`, `${out}/portada.png`], "escribe en el out/ del run que continúa");
  assert.equal((await readExternalRun(data.root, resumed.run_id)).out, out);
  // Lo que no se reanuda.
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", resume: resumed.run_id, env: data.env }), /EXTERNAL-RESUME-INVALID: .*terminó COMPLETED/);
  const lost = await data.record("codex", "TIMED_OUT");
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", resume: lost.run_id, env: data.env }), /EXTERNAL-RESUME-INVALID: .*no guardó la sesión/);
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", resume: cut.run_id, provider: "claude", env: data.env }), /EXTERNAL-RESUME-INVALID: .*es de codex/);
  // Claude se reanuda con --resume y la sesión que Nilo le fijó.
  const claude = externalInvocation("claude", "read", { root: data.root, runDirectory: join(data.root, ".Nilo", "runtime", "external", "ext-x1-abc123"),
    resume: true, providerSession: "0b7c2a3e-1111-4222-8333-444455556666" });
  assert.deepEqual(claude.args, ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--resume", "0b7c2a3e-1111-4222-8333-444455556666"]);

  // Un run nuevo de la unit nombra los borradores de los intentos que no completaron.
  const fresh = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", env: { ...data.env, FAKE_CLI_WRITE: "final.png" } });
  assert.equal(fresh.status, "COMPLETED");
  assert.match(JSON.parse(await readFile(data.log("codex"), "utf8")).stdin, new RegExp(`Intentos anteriores dejaron estos borradores.*${out}/boceto.png`));
});

test("3: con el que toca en pausa, sin permiso o ausente, se propone otro que tenga la capacidad, sin preguntar (E3, 22.5.0)", async (t) => {
  const data = await project(t, REVIEW);
  // Sin proveedor de sesión conocido, code-review la tienen Claude y Codex.
  await data.consent("claude");
  await data.record("claude", "EXHAUSTED", { provider_session: "0b7c2a3e-1111-4222-8333-444455556666" });
  await pauseProvider(data.root, "claude", { reason: "EXHAUSTED", run_id: "ext-r1-abc121", since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString() });
  const alternative = await data.step(null);
  assert.equal(alternative.state, "alternative");
  assert.equal(alternative.provider, "codex");
  assert.match(alternative.step.command, /--provider codex/);
  assert.doesNotMatch(alternative.step.why, /pide el permiso/);
  assert.match(alternative.why, /Claude está en pausa.*Codex también tiene code-review/);
  // Con un «no» previo del propietario en la initiative, ya no es alternativa.
  await data.consent("codex", DENY);
  const waiting = await data.step(null);
  assert.equal(waiting.state, "wait");
  assert.match(waiting.why, /Codex no tiene permiso/);
});

test("4: sin alternativa y required, sólo esa unit espera con la hora de vuelta; al vencer la pausa, se reanuda", async (t) => {
  const data = await project(t);
  await data.consent("codex");
  const cut = await data.record("codex", "EXHAUSTED", { provider_session: "0199bbbb-1111-7222-8333-444455556666" });
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await pauseProvider(data.root, "codex", { reason: "EXHAUSTED", run_id: cut.run_id, since: new Date().toISOString(), until });
  const wait = await data.step();
  assert.equal(wait.state, "wait");
  assert.match(wait.why, new RegExp(`Vuelve hacia ${until}: entonces next propone reanudar`));
  assert.match(wait.step.command, /^nilo work:update --id /);
  // next: la unit no se delega ni se elige mientras haya otro trabajo; sin otro, el paso es decidir.
  let payload = await nextAction({ project: data.root, sessionId: "S-claude" });
  assert.deepEqual(payload.external_needs.map((entry) => entry.state), ["wait"]);
  assert.match(payload.next.command, /^nilo work:update --id /);
  // Vencida la pausa, la regla vuelve a dar la reanudación.
  await pauseProvider(data.root, "codex", { reason: "EXHAUSTED", run_id: cut.run_id, since: new Date().toISOString(), until: new Date(Date.now() - 1000).toISOString() });
  payload = await nextAction({ project: data.root, sessionId: "S-claude" });
  assert.equal(payload.next.command, `nilo external:run --session-id S-claude --resume ${cut.run_id}`);
});

test("5: sin alternativa y no required, el rol sigue sin el insumo y Nilo registra la decisión una sola vez", async (t) => {
  const data = await project(t, { ...IMAGE, required: false });
  await data.consent("codex", DENY);
  const without = await data.step();
  assert.equal(without.state, "without");
  // Leer la decisión no registra nada (V1, 22.4.1): seguir sin el insumo es un estado derivado.
  assert.match((await nextAction({ project: data.root, sessionId: "S-claude" })).next.command, new RegExp(`--id ${data.unit} .*--role ui-ux`));
  assert.equal(((await getWorkItem(data.root, data.unit)).item.decisions ?? []).length, 0, "la decisión sola no escribe");
  const { applyNextEffects, nextDecision } = await import("#work/next");
  for (let turn = 0; turn < 2; turn += 1) {
    const { payload, effects } = await nextDecision({ project: data.root, sessionId: "S-claude" });
    await applyNextEffects(data.root, effects);
    assert.match(payload.next.command, new RegExp(`--id ${data.unit} .*--role ui-ux`), "se delega el rol sin el insumo");
  }
  const { decisions } = (await getWorkItem(data.root, data.unit)).item;
  assert.equal(decisions.length, 1, "una sola vez");
  assert.equal(decisions[0].role, "nilo");
  assert.deepEqual(decisions[0].external, { capability: "image-generation", runs: [] });
  assert.match(decisions[0].decision, /Sigue sin el insumo externo \(image-generation\).*Codex no tiene permiso/);
});

test("6: con el tope de intentos de la unit, nunca otro run: se trata como sin alternativa", async (t) => {
  const data = await project(t);
  await data.consent("codex");
  const config = harnessPaths(data.root).config;
  await writeFile(config, JSON.stringify({ ...(await readJson(config)), external: { max_attempts: 2 } }, null, 2));
  await data.record("codex", "FAILED");
  assert.equal((await data.step()).state, "run");
  await data.record("codex", "INTERRUPTED", { provider_session: "0199bbbb-1111-7222-8333-444455556666" });
  const capped = await data.step();
  assert.equal(capped.state, "wait", "aunque el proveedor esté disponible y haya sesión que reanudar");
  assert.match(capped.why, /ya lleva 2 intentos externos \(el tope es 2, external\.max_attempts\)/);
});

test("un run vivo de la unit se espera, y una CLI que la última detección no encontró no se propone", async (t) => {
  const data = await project(t);
  await data.consent("codex");
  const live = await data.record("codex", "RUNNING", { heartbeat_at: new Date().toISOString() });
  const running = await unitRunsStep(data.root, { item: { id: data.unit } });
  assert.equal(running.state, "running");
  assert.equal(running.step.command, `nilo external:status --run ${live.run_id} --wait`);
  await rm(join(data.root, ".Nilo", "runtime", "external"), { recursive: true, force: true });
  // external:run deja dicho que la CLI no está; next no la vuelve a proponer.
  const missing = { ...data.env, PATH: data.env.PATH.split(process.platform === "win32" ? ";" : ":").slice(1).join(process.platform === "win32" ? ";" : ":") };
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", env: missing }), /EXTERNAL-AGENT-UNAVAILABLE/);
  const absent = await data.step();
  assert.equal(absent.state, "wait");
  assert.match(absent.why, /Codex no estaba instalado la última vez/);
  // Instalada otra vez, la siguiente detección lo borra.
  assert.equal((await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", env: { ...data.env, FAKE_CLI_WRITE: "a.png" } })).status, "COMPLETED");
});
