import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { admission } from "#agents/admission";
import { claimWorkItem } from "#work/claims";
import { addQuestions } from "#work/human-gate";
import { updateWorkItem } from "#work/work-items";
import { compactNext, nextDetail } from "#work/next";
import { WAIT_CAUSES, admissionCause, waitCause } from "#work/wait-cause";
import { OWNER_WORDS, ownerStep } from "#work/owner-words";
import { takeLease } from "#agents/relay-state";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

// F0 (1.8.0): `next` sólo decía por qué espera algo con una frase. Quien quisiera mostrarlo tenía que adivinarlo del texto.

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-cause-${process.pid}`);
const INITIATIVE = "causas";

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-cause-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Causas" }));
  return resolveProject(created);
}

/** Una fase con las units que se piden (`{ file, dependsOn, tests }`) y, si se pide, otra detrás. */
async function units(root, specs, { later = false } = {}) {
  const input = (spec, index) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable número ${index}`, kind: "general", assignedRole: "orchestrator", risk: "low",
    readSet: ["docs/**"], writeSet: [spec.file ?? `docs/${index}.md`], dependsOn: spec.dependsOn?.(ids) ?? [], acceptance: ["Queda entregado"],
    tests: [spec.test ?? `node -e "process.exit(0)" ${index}`] });
  const ids = [];
  let placement = { phaseTitle: "Exploración", phaseKind: "exploracion", blockTitle: "Bloque", blockScope: ["docs/**"] };
  for (const [index, spec] of specs.entries()) {
    const added = await addAuthorizedWorkItem({ project: root, ...input(spec, index), ...placement });
    placement = { phase: added.placement_review.placement.phase.id, block: added.placement_review.placement.block.id };
    ids.push(added.id);
  }
  if (later) ids.push((await addAuthorizedWorkItem({ project: root, ...input({}, "siguiente"), phaseTitle: "Planeación", phaseKind: "planeacion",
    blockTitle: "Después", blockScope: ["docs/**"] })).id);
  return ids;
}

const causes = (payload) => Object.fromEntries((payload.waits ?? []).map(({ unit, cause }) => [unit, cause]));

test("cada unit que no puede empezar dice por qué, con su evidencia; la que se trabaja no espera nada", async (t) => {
  const root = await proyecto(t);
  const [working, clash, after, asked, later] = await units(root, [{ file: "docs/a/**" }, { file: "docs/a/b.md" }, { dependsOn: (ids) => [ids[0]] }, {}], { later: true });
  await claimWorkItem({ project: root, id: working, owner: "orq", role: "orchestrator" });
  await addQuestions(root, INITIATIVE, [{ header: "Formato", question: "¿Qué formato quieres?", affects: [asked],
    options: [{ label: "Uno", description: "El primero" }, { label: "Otro", description: "El segundo" }] }], { source: "orchestrator" });

  const payload = await nextAction({ project: root });
  const found = causes(payload);
  assert.equal(found[working], undefined);
  assert.deepEqual(found[clash], { code: "reservation-conflict", evidence: { with: working } });
  assert.deepEqual(found[after], { code: "dependency-open", evidence: { on: [working] } });
  assert.equal(found[asked].code, "human-gate");
  assert.equal(found[asked].evidence.questions.length, 1);
  assert.ok(Date.parse(found[asked].since), "desde cuándo espera la pregunta");
  assert.deepEqual(found[later], { code: "phase-order", evidence: { phase: "P-001", open: "P-000", pending: 4 } });
  assert.deepEqual(payload.launch.waiting.find((entry) => entry.unit === clash).cause, found[clash], "el lote da la misma causa");
  assert.equal(compactNext(payload).waits, undefined, "la de cada turno no la repite");
  assert.deepEqual(nextDetail(payload, "waits").waits, payload.waits);
});

test("el paso que espera lleva la causa: la pregunta que lo retiene todo, la decisión que falta y no tener trabajo", async (t) => {
  const root = await proyecto(t);
  const [first, second] = await units(root, [{}, { dependsOn: (ids) => [ids[0]] }]);
  const [question] = (await addQuestions(root, INITIATIVE, [{ header: "Formato", question: "¿Qué formato quieres?",
    options: [{ label: "Uno", description: "El primero" }, { label: "Otro", description: "El segundo" }] }], { source: "orchestrator" })).questions;
  const held = await nextAction({ project: root });
  assert.deepEqual([held.next.cause.code, held.next.cause.unit, held.next.cause.evidence.questions], ["human-gate", first, [question.id]]);

  const { answerQuestions } = await import("#work/human-gate");
  await answerQuestions(root, INITIATIVE, [{ question_id: question.id, choice: "Uno" }]);
  await updateWorkItem(root, first, { status: "BLOCKED" });
  const blocked = await nextAction({ project: root });
  assert.deepEqual([blocked.next.cause.code, blocked.next.cause.unit], ["unit-blocked", first]);
  assert.deepEqual(causes(blocked)[second], { code: "dependency-blocked", evidence: { on: [first] } });

  for (const id of [first, second]) await updateWorkItem(root, id, { status: "DONE" });
  assert.equal((await nextAction({ project: root })).next.cause.code, "no-work");
});

test("si no cabe otro agente, la causa distingue el tope, el presupuesto, la memoria, la pausa y la máquina", () => {
  const free = { limit: 2, live: [], free: 2, pauses: [] };
  const capacity = { heavy: {}, subagents: { claude: { limit: 1, live: [{ agent_id: "a", role: "ui-ux", target: "U", status: "DISPATCHED" }], free: 0 } },
    external: { codex: { ...free, pauses: [{ account: "default", reason: "EXHAUSTED", since: "2026-12-24T10:00:00.000Z", until: "2026-12-24T15:00:00.000Z" }] }, gemini: free },
    local: { limit: 1, live: 1 } };
  const of = (asked, extra = {}) => admissionCause(admission({ ...capacity, ...extra }, asked), asked);
  assert.deepEqual(of({ provider: "claude", model: "sonnet" }), { code: "capacity", evidence: { kind: "subagent", cap: "subagents", provider: "claude", limit: 1, live: 1 } });
  assert.deepEqual(of({ kind: "external-run", provider: "codex" }), { code: "provider-paused", since: "2026-12-24T10:00:00.000Z",
    evidence: { provider: "codex", account: "default", reason: "EXHAUSTED", until: "2026-12-24T15:00:00.000Z" } });
  assert.deepEqual(of({ kind: "external-run", provider: "gemini" }), { code: "capacity", evidence: { kind: "external-run", cap: "machine", provider: "gemini", limit: 1 } });
  assert.deepEqual(admissionCause({ cap: "budget", budget: { provider: "claude" }, until: "2026-12-25T00:00:00.000Z" }),
    { code: "budget", evidence: { provider: "claude", until: "2026-12-25T00:00:00.000Z" } });
  assert.deepEqual(admissionCause({ cap: "memory", provider: "claude", account: null }), { code: "memory", evidence: { provider: "claude" } });
});

test("el vocabulario es cerrado: un código desconocido no se puede escribir y ninguno sobra", async () => {
  assert.throws(() => waitCause("porque-si"), /NEXT-CAUSE-UNKNOWN/);
  const work = new URL("../src/work/", import.meta.url);
  const sources = (await Promise.all((await readdir(work)).filter((name) => name.endsWith(".mjs")).map((name) => readFile(new URL(name, work), "utf8")))).join("\n");
  const unused = Object.keys(WAIT_CAUSES).filter((code) => !new RegExp(`[cC]ause\\((?:[^;]*? \\? waitCause\\()?"${code}"`).test(sources));
  assert.deepEqual(unused, []);
});

/** EI3 (1.8.0): la página copiaba el texto del agente, y quien mira sin sesión leía «planificar» con todo en manos de otra. */
test("cada causa tiene su frase para el propietario, sin órdenes ni jerga, y la salida del agente no la lleva", async (t) => {
  assert.deepEqual(Object.keys(OWNER_WORDS).sort(), Object.keys(WAIT_CAUSES).sort());
  for (const [code, words] of Object.entries(OWNER_WORDS)) assert.doesNotMatch(words, /\bnilo [a-z]|`|--|\bunit\b|claim|initiative|lease/, code);
  const root = await proyecto(t);
  const empty = await nextAction({ project: root });
  assert.equal(empty.next.for_owner, "Cuéntale al agente qué quieres construir.");
  assert.equal(compactNext(empty).next.for_owner, undefined);
  await units(root, [{}]);
  assert.match((await nextAction({ project: root })).next.for_owner, /«Objetivo verificable número 0»\. No tienes que hacer nada\./);
  assert.match(ownerStep({ do: "x", maintenance: "memory" }), /lo que recuerda del proyecto/);
  assert.match(ownerStep({ do: "x", owner_decision: true }), /decides tú/);
});

test("quien mira sin sesión ve quién trabaja lo abierto, y la sesión que llega puede empezar otro pedido", async (t) => {
  const root = await proyecto(t);
  const [first] = await units(root, [{}, { file: "docs/otro.md" }]);
  await claimWorkItem({ project: root, id: first, owner: "alguien", role: "orchestrator" });
  await takeLease(root, "S-otra", { initiative: INITIATIVE });
  const seen = await nextAction({ project: root });
  assert.equal(seen.next.cause.code, "other-session");
  assert.deepEqual(seen.next.cause.evidence, { initiatives: [INITIATIVE], holders: ["S-otra"] });
  assert.equal(seen.next.command, undefined, "no es trabajo de quien mira");
  assert.equal(seen.next.for_owner, "Hay otra sesión trabajando. No tienes que hacer nada.");
  const [held] = seen.held_elsewhere;
  assert.deepEqual([held.initiative, held.open_units, held.working.map((entry) => entry.unit)], [INITIATIVE, 2, [first]]);
  assert.deepEqual(Object.keys(compactNext(seen).held_elsewhere[0]).sort(), ["holder", "initiative", "until"]);
  const other = await nextAction({ project: root, sessionId: "S-nueva" });
  assert.match(other.next.why, /^las units abiertas \(2\) las trabaja otra sesión; ésta puede empezar otro pedido\./);
  assert.match((await nextAction({ project: root, sessionId: "S-otra" })).next.command, new RegExp(first), "la suya sigue con lo suyo");
});
