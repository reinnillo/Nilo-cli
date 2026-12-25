import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths, resolveProject } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { readDeployState, recordLive } from "#execution/deploy";
import { withdrawSkips, askToSkip, CLOSE_ANYWAY } from "#work/live-closing";
import { appendBlockEntry } from "#work/block-record";
import { blockOf } from "#work/blocks";
import { claimWorkItem } from "#work/claims";
import { answerHumanGate, readHumanGate } from "#work/human-gate";
import { recordRoleOutcome } from "#work/history";
import { readHistory } from "#work/history-store";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { gitIn } from "./support/code-cycle.mjs";

/** CT3 (1.8.0): una entrega publicada se cierra con el sistema real probado, o con el sí del propietario a no probarlo. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-closing-${process.pid}`);
const later = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

/** Una unit general de una fase `kind`, reclamada, en un proyecto con esa configuración. */
async function delivery(t, { kind = "entrega", deploy = { command: "npm run publicar" }, live = { command: "npm run vivo", base_url: "https://x.example.com" } } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cierre-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  await applyInstallPlan(await buildInstallPlan({ project: parent, name: "Cierre" }));
  const root = await resolveProject(parent);
  for (const args of [["init"], ["config", "user.email", "h@e.invalid"], ["config", "user.name", "H"], ["add", "."], ["commit", "-m", "inicio"]]) gitIn(root, args);
  const file = harnessPaths(root).config;
  const config = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...config, ...(deploy ? { deploy } : {}), ...(live ? { live_verification: live } : {}) }));
  const { id } = await addAuthorizedWorkItem({ project: root, kind: "general", assignedRole: "orchestrator", deliverable: "report", risk: "low", goal: "Entregar la tienda publicada", initiativeId: "tienda",
    phaseTitle: "Entrega", phaseKind: kind, phaseDeliverable: "La tienda publicada", phaseExitCriteria: "La tienda responde", blockTitle: "Salida", blockScope: ["docs/**"],
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La tienda está publicada"], tests: ["node --version"] });
  const block = (await blockOf(root, id)).ref;
  await claimWorkItem({ project: root, id, owner: "orq", role: "orchestrator" });
  const close = () => recordRoleOutcome({ project: root, id, role: "orchestrator", outcome: "COMPLETED", agentId: "orq", evidence: ["Publicada. Sin verificar: prueba con sesión real"] });
  const deployed = (at) => appendBlockEntry(root, block, { kind: "deploy", at: later(at), command: "x", exit_code: 0, passed: true });
  const walked = (at, passed = true) => recordLive(root, { at: later(at), passed, exit_code: passed ? 0 : 1, output: "", evidence: "x", blocks: [] });
  const status = async () => (await getWorkItem(root, id)).item.status;
  return { root, id, block, close, deployed, walked, status };
}

test("con lo publicado sin probar no se cierra ni escribe nada, y next lo dice antes", async (t) => {
  const { root, id, close, deployed, walked, status } = await delivery(t);
  await deployed(-60);
  await assert.rejects(close(), /DONE-LIVE-VERIFICATION-MISSING.*nadie ha probado lo publicado.*nilo verify:live.*nilo verify:skip --id/s);
  assert.equal((await readHistory(root, id))?.events?.length ?? 0, 0);
  assert.notEqual(await status(), "DONE");
  const { next } = await nextAction({ project: root });
  assert.match(next.command, /^nilo history:record/);
  assert.deepEqual([next.before_close.command, next.before_close.alternatives], ["nilo verify:live", [`nilo verify:skip --id ${id}`]]);

  await walked(-90);
  await assert.rejects(close(), /DONE-LIVE-VERIFICATION-MISSING/, "una prueba de antes de publicar no vale");
  await walked(-30, false);
  await assert.rejects(close(), /la prueba de lo publicado falló/);
  await walked(-20);
  assert.equal((await nextAction({ project: root })).next.before_close, undefined);
  await close();
  assert.equal(await status(), "DONE");
  assert.ok((await readHistory(root, id)).events.at(-1).live.verified_at);
});

test("con algo aprobado sin publicar o sin decir cómo se prueba, pide eso", async (t) => {
  const { root, block, close, deployed } = await delivery(t, { live: null });
  await deployed(-60);
  await assert.rejects(close(), /no dice cómo se prueba.*nilo verify:config/s);
  await writeFile(join(harnessPaths(root).runtime, "deploy.json"), JSON.stringify({ ...await readDeployState(root), pending: [{ block, commits: ["a"], since: later(0) }] }));
  await assert.rejects(close(), /sin publicar.*nilo deploy/s);
});

test("el propietario puede cerrarla sin probar: queda anotado, vale para esa publicación y sobra si se prueba", async (t) => {
  const { root, id, close, deployed, walked, status } = await delivery(t);
  assert.equal((await askToSkip({ project: root, id })).status, "NOT_NEEDED", "sin publicar nada no hay qué probar");
  await deployed(-60);
  const asked = await askToSkip({ project: root, id });
  assert.equal(asked.status, "PENDING");
  assert.equal((await askToSkip({ project: root, id })).question, asked.question, "no se pregunta dos veces");
  const answer = (question, choice) => answerHumanGate({ project: root, initiative: "tienda", questionId: question, choice });
  await answer(asked.question, "Probarlo antes");
  assert.equal((await askToSkip({ project: root, id })).status, "DENIED");
  await assert.rejects(close(), /pidió probarlo antes/);

  // Otra publicación es otra decisión; si se prueba antes de que conteste, la pregunta sobra.
  await deployed(-50);
  const again = await askToSkip({ project: root, id });
  assert.notEqual(again.question, asked.question);
  await walked(-40);
  await withdrawSkips(root);
  assert.deepEqual((await readHumanGate(root, "tienda")).questions.filter((entry) => !entry.answer), []);
  await deployed(-30);
  await answer((await askToSkip({ project: root, id })).question, CLOSE_ANYWAY);
  await close();
  assert.equal(await status(), "DONE");
  assert.match((await readHistory(root, id)).events.at(-1).live.exception.question_id, /^Q-/);
});

test("no toca a quien no publica, a otra fase ni a una entrega que no publicó nada", async (t) => {
  for (const options of [{ deploy: null }, { kind: "planeacion" }, {}]) {
    const { close, deployed, status } = await delivery(t, options);
    if (Object.keys(options).length) await deployed(-60);
    await close();
    assert.equal(await status(), "DONE", JSON.stringify(options));
  }
});
