import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readGuide } from "#agents/guides";
import { TIME_KINDS, diagnose, diagnoseStages, united } from "#runtime/diagnosis";
import { recordStages } from "#runtime/timing-ledger";
import { startViewServer } from "#view/server";
import { WAIT_CAUSES } from "#work/wait-cause";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/** T1 (1.8.0): en qué se fue el tiempo, sin sumar lo que se solapa y diciendo lo que no se sabe. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-diagnosis-${process.pid}`);
const MINUTE = 60_000;
const T0 = Date.parse("2026-01-01T10:00:00.000Z");
const at = (minute) => new Date(T0 + minute * MINUTE).toISOString();
let serial = 0;
const stage = (kind, from, to, extra = {}) => ({ id: `s${serial += 1}`, kind, source: "prueba", started_at: at(from), ended_at: to === null ? null : at(to), outcome: "COMPLETED", ...extra });
const run = (stages, options = {}) => diagnoseStages(stages, { to: T0 + 100 * MINUTE, now: T0 + 100 * MINUTE, ...options });

test("lo solapado se une: ni un tipo ni la cobertura pasan del tiempo de reloj", () => {
  assert.deepEqual(united([[5, 9], [1, 3], [2, 4], [7, 8], [3, 3]]), [[1, 4], [5, 9]]);
  // Dos agentes a la vez, y una herramienta dentro del rato de otro.
  const result = run([stage("model", 0, 30), stage("model", 10, 40), stage("tool", 20, 50), stage("test", 60, 70), stage("test", 60, 70, { outcome: "FAILED" })]);
  assert.equal(result.wall_ms, 100 * MINUTE);
  assert.deepEqual([result.kinds.model.ms, result.kinds.tool.ms, result.kinds.test.ms].map((ms) => ms / MINUTE), [40, 30, 10]);
  assert.equal(result.coverage.ms / MINUTE, 60, "80 minutos de etapas explican 60 de reloj");
  assert.equal(result.overlap_ms / MINUTE, 20);
  assert.equal(result.coverage.ms + result.unknown.ms, result.wall_ms);
  assert.deepEqual([result.kinds.model.count, result.kinds.test.failed, result.failed.ms / MINUTE], [2, 1, 10]);
});

test("lo que nadie midió se dice con sus huecos, y un claim no cuenta como explicado", () => {
  const result = run([stage("claim", 0, 60), stage("cycle", 0, 60), stage("model", 0, 10), stage("tool", 40, 50)]);
  assert.equal(result.coverage.percent, 20);
  assert.equal(result.kinds.claim, undefined);
  assert.equal(result.unknown.held_ms / MINUTE, 40);
  assert.deepEqual(result.unknown.gaps.map((gap) => [gap.ms / MINUTE, gap.during]), [[50, "nadie la tenía reservada"], [30, "alguien tenía la unit reservada"]]);
});

test("una pregunta sin contestar sigue corriendo; otra etapa sin final no se inventa", () => {
  const result = run([stage("model", 0, 10), stage("wait-owner", 20, null, { outcome: "PENDING" }), stage("tool", 5, null, { outcome: "RUNNING" }), stage("test", 30, 10), stage("tool", 0, 1, { started_at: null })]);
  assert.equal(result.kinds["wait-owner"].ms / MINUTE, 80);
  assert.equal(result.kinds.tool, undefined);
  assert.deepEqual([result.open.count, result.open.kinds, result.unmeasured], [1, ["tool"], 2]);
  assert.deepEqual(run([]), { measured: false, stages: 0, open: 0, unmeasured: 0 });
});

test("por unit, por initiative y por periodo, desde los registros de un proyecto y en la página", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-diagnosis-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "tiempos");
  await entregar(root);
  await auditar(root);
  await addAuthorizedWorkItem({ project: root, id: "SIN-TIEMPOS", goal: "Una unit que nadie ha empezado", readSet: ["docs/**"], writeSet: ["docs/**"], placed: true, acceptance: ["ok"], tests: ["npm test"] });
  await recordStages(root, [stage("wait-provider", 0, 5, { source: "provider-pause", provider: "claude" })]);

  const unit = await diagnose({ project: root, id: UNIT });
  assert.deepEqual([unit.unit, unit.status, unit.closed, unit.measured], [UNIT, "DONE", true, true]);
  assert.ok(unit.kinds.test.count >= 1 && unit.kinds.test.sources.includes("code-command"));
  assert.ok(unit.coverage.ms <= unit.wall_ms && unit.queued_ms >= 0);
  assert.equal(unit.kinds["wait-provider"], undefined, "la pausa es de la cuenta, no de la unit");
  const empty = await diagnose({ project: root, id: "SIN-TIEMPOS" });
  assert.equal(empty.measured, false);
  assert.match(empty.means, /no se sabe/);

  const initiative = UNIT.includes("/") ? UNIT.split("/")[0] : unit.initiative;
  if (initiative) assert.ok((await diagnose({ project: root, initiative })).slowest.some((entry) => entry.unit === UNIT));
  const period = await diagnose({ project: root, since: at(0), until: at(10) });
  assert.deepEqual([period.wall_ms / MINUTE, period.kinds["wait-provider"].percent], [10, 50]);
  for (const options of [{ id: "NO-ESTA" }, { id: UNIT, since: at(0) }, { since: "ayer" }, { since: at(5), until: at(1) }, { initiative: "no-esta" }]) await assert.rejects(diagnose({ project: root, ...options }), { code: "DIAGNOSE-FILTER" });

  const server = await startViewServer({ project: root, live: false });
  t.after(() => server.close());
  const shown = await fetch(`${server.url.replace(/\/$/, "")}/api/time?unit=${encodeURIComponent(UNIT)}`);
  assert.equal(shown.status, 200);
  assert.equal((await shown.json()).unit, UNIT);
  assert.equal((await fetch(`${server.url.replace(/\/$/, "")}/api/time?unit=no`)).status, 400);
});

// D1 (1.8.0): la guía nombra lo que el código da; si un campo o una causa cambian de nombre, se entera aquí.
test("la guía `timing` sólo nombra causas, tipos y campos que existen", async () => {
  const { content } = await readGuide({ topic: "timing" });
  const section = (title) => { assert.ok(content.includes(title), title); return content.slice(content.indexOf(title)).split("\n## ")[0]; };
  const named = (text) => [...text.matchAll(/`([a-z][a-z_+-]+)`/g)].map((match) => match[1]);
  const causes = named(section("## Why it is stopped")).filter((name) => !["cause", "waits", "next"].includes(name));
  assert.ok(causes.length > 10);
  for (const cause of causes) assert.ok(Object.hasOwn(WAIT_CAUSES, cause), `${cause} no es una causa de espera`);
  const result = run([stage("model", 0, 30), stage("model", 10, 40), stage("tool", 50, null)]);
  const known = new Set([...Object.keys(result), ...Object.keys(result.unknown), ...Object.keys(TIME_KINDS), "queued_ms", "account_pauses_ms", "summarized_until"]);
  for (const name of named(section("## Where the time went"))) assert.ok(known.has(name), `diagnose no da ${name}`);
});
