import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { OFFER_LATER_DAYS, answerAutonomyOffer, autonomyOffer } from "#autonomy/offer";
import { installAutonomy } from "#autonomy/autonomy";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { provenInstall } from "./support/autonomy.mjs";

/**
 * P1, 22.7.0: `next` propone la autonomía una vez a la sesión del propietario;
 * leer no la consume, y sólo la apagan la instalación o su respuesta.
 */

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo propuesta "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Propuesta" }));
  const root = await resolveProject(created);
  const env = { NILO_HOME: join(parent, "nilo-home"), USER: "nilo-test" };
  const observeType = async () => ({ type: "server", why: "Linux sin batería ni sesión gráfica: un servidor" });
  const offer = (extra = {}) => autonomyOffer(root, { openUnits: 1, provider: "claude", env, platform: "linux", observeType, ...extra });
  return { parent, root, env, offer };
}

test("se propone con el tipo detectado, la cuenta de la sesión y los comandos de cada respuesta; leerla dos veces la sigue proponiendo (P1)", async (t) => {
  const data = await fixture(t);
  const first = await data.offer();
  assert.equal(first.machine_type.type, "server");
  assert.equal(first.account, "claude:default");
  assert.match(first.question, /initiatives.*orden.*servidor/s);
  assert.match(first.commands.yes, /^nilo autonomy:setup --initiatives ID\[,ID…\] --type server --account claude:default --project /);
  assert.match(first.commands.no, /autonomy:offer --decline/);
  assert.match(first.does_not, /No hace push/);
  assert.deepEqual(await data.offer(), first, "leer no la consume");
});

test("no se propone a una desatendida, sin timer, con el proyecto registrado (también suspendido por off), sin trabajo, con un no o con un más tarde vigente (P1)", async (t) => {
  const data = await fixture(t);
  assert.equal(await data.offer({ env: { ...data.env, NILO_CHAT: "chat-1" } }), null, "desde un chat no se puede contestar");
  assert.equal(await data.offer({ env: { ...data.env, NILO_UNATTENDED: "una-x" } }), null, "sesión desatendida");
  assert.equal(await data.offer({ platform: "aix" }), null, "plataforma sin timer");
  assert.equal(await data.offer({ openUnits: 0 }), null, "sin trabajo pendiente");
  const later = await answerAutonomyOffer({ project: data.root, answer: "later", env: data.env, now: new Date("2026-11-24T00:00:00Z") });
  assert.equal(later.status, "later");
  assert.equal(await data.offer({ now: new Date("2026-11-30T00:00:00Z") }), null, "más tarde, vigente");
  assert.ok(await data.offer({ now: new Date(Date.parse("2026-11-24T00:00:00Z") + (OFFER_LATER_DAYS + 1) * 86_400_000) }), "más tarde, vencido");
  await answerAutonomyOffer({ project: data.root, answer: "declined", env: data.env });
  assert.equal(await data.offer({ now: new Date("2027-06-01T00:00:00Z") }), null, "un no, hasta que lo pida");
  await assert.rejects(answerAutonomyOffer({ project: data.root, answer: "declined", env: { ...data.env, NILO_UNATTENDED: "una-x" } }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  await assert.rejects(answerAutonomyOffer({ project: data.root, answer: "quizá", env: data.env }), /AUTONOMY-OFFER-ANSWER/);

  const registered = await fixture(t);
  await installAutonomy({ prove: provenInstall, project: registered.root, type: "server", account: "claude:default", env: registered.env, platform: "linux",
    home: join(registered.parent, "home"), run: () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" }) });
  assert.equal(await registered.offer(), null, "ya registrado, o suspendido por off: no se vuelve a proponer sola");
});

test("next la lleva a la sesión del propietario junto al paso, y no a un subagente (P1)", async (t) => {
  const { nextAction } = await import("#work/next");
  const { startAgentSession } = await import("#agents/agents");
  const data = await fixture(t);
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = data.env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-OFERTA", goal: "Trabajo pendiente para proponer la autonomía", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: data.root, provider: "claude" });
  const owner = await nextAction({ project: data.root, sessionId: session.session_id });
  if (["linux", "darwin", "win32"].includes(process.platform)) {
    assert.ok(owner.autonomy_offer, "la sesión del propietario la recibe");
    assert.ok(owner.next, "junto al paso, sin sustituirlo");
    assert.ok((await nextAction({ project: data.root, sessionId: session.session_id })).autonomy_offer, "leer dos veces sigue proponiendo");
  }
  assert.equal((await nextAction({ project: data.root, sessionId: session.session_id, agentId: "dev-1" })).autonomy_offer, undefined, "un subagente no");
});
