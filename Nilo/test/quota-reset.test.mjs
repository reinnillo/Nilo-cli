import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runEnding } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { classifyEnding, parseStructured, resetsAt } from "#agents/external-failures";
import { codexRateLimits, exhaustedUntil } from "#runtime/usage-formats";

/**
 * MC1 (1.7.3): una cuenta sin cupo espera hasta la hora real en que vuelve. Los mensajes son los que Claude 2.1.355 y
 * Codex 0.178.0 dejaron en sus registros en diciembre de 2026.
 */
const NOW = Date.parse("2026-12-20T10:00:00.000Z");
const at = (text, now = NOW, options = {}) => resetsAt(text, now, options);

test("una fecha con día se lee en su zona: con año, sin él, con minutos y sin ellos", () => {
  const cases = {
    "You've hit your weekly limit · resets Dec 22, 3am (UTC)": "2026-12-22T03:00:00.000Z",
    "You've hit your weekly limit · resets Dec 23, 3pm (UTC)": "2026-12-23T15:00:00.000Z",
    "resets Dec 23, 3:40pm (UTC)": "2026-12-23T15:40:00.000Z",
    "resets Dec 23 at 3pm (Europe/Madrid)": "2026-12-23T14:00:00.000Z",
    "resets December 23, 2026, 15:00 (UTC)": "2026-12-23T15:00:00.000Z",
    "resets Dec 23, 3pm (UTC) (error type rate_limit, HTTP 429)": "2026-12-23T15:00:00.000Z",
    "resets 3pm (UTC)": "2026-12-20T15:00:00.000Z",
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(at(text), expected, text);
});

test("sin año es la próxima vez que llega, también al cruzar fin de año, y una fecha que acaba de pasar no espera un año", () => {
  assert.equal(at("resets Jan 2, 3am (UTC)", Date.parse("2026-12-30T10:00:00.000Z")), "2027-01-02T03:00:00.000Z");
  assert.equal(at("resets Dec 31, 11pm (America/Panama)", Date.parse("2026-12-31T20:00:00.000Z")), "2027-01-01T04:00:00.000Z", "su día en la zona");
  assert.equal(at("resets Dec 19, 3am (UTC)"), null, "ya pasó: la pausa por defecto, no hasta el año que viene");
  assert.equal(at("resets Dec 19, 2026, 3am (UTC)"), null);
  // El mensaje dice el minuto, no el segundo: dentro de ese minuto el cupo aún no volvió, y no es mañana.
  assert.equal(at("resets 10am (UTC)", NOW + 20_000), "2026-12-20T10:01:00.000Z");
});

test("un cambio de hora entre hoy y la fecha se cuenta con el desfase de ese día", () => {
  const march = Date.parse("2027-03-26T10:00:00.000Z");
  assert.equal(at("resets Mar 27, 3pm (Europe/Madrid)", march), "2027-03-27T14:00:00.000Z");
  assert.equal(at("resets Mar 29, 3pm (Europe/Madrid)", march), "2027-03-29T13:00:00.000Z");
  assert.equal(at("resets Oct 26, 3pm (Europe/Madrid)", Date.parse("2026-10-23T10:00:00.000Z")), "2026-10-26T14:00:00.000Z");
});

test("la hora sin zona de Codex es la de esta máquina, y sólo si su catálogo lo declara", () => {
  const zone = "America/Panama";
  // El caso real: 18:08 UTC en una máquina a -5; su ventana volvía a las 18:46 UTC.
  assert.equal(at("You've hit your usage limit. Upgrade to Pro, or try again at 1:46 PM.", Date.parse("2026-12-16T18:08:10.000Z"), { zone }), "2026-12-16T18:46:00.000Z");
  assert.equal(at("try again at Dec 25th, 2026 3:36 PM.", NOW, { zone }), "2026-12-25T20:36:00.000Z");
  assert.equal(at("try again at Jan 1st, 2027 12:05 AM", NOW, { zone }), "2027-01-01T05:05:00.000Z");
  assert.equal(at("try again at 1:46 PM."), null, "sin zona declarada no se adivina");
  assert.equal(at("resets 3pm (PST)", NOW, { zone }), null, "una zona que no se sabe leer no se cambia por la local");
  assert.equal(EXTERNAL_AGENTS.codex.limits.clock, "local");
  assert.equal(EXTERNAL_AGENTS.claude.limits, undefined);
});

test("un texto ambiguo o una fecha imposible siguen cayendo a la pausa por defecto", () => {
  const zone = "UTC";
  for (const text of ["resets Feb 30, 3pm (UTC)", "resets Dec 32, 3pm (UTC)", "resets Dec 23 (UTC)", "resets Dec 23, 13pm (UTC)", "resets Dec 23, 25:00 (UTC)", "resets soon", "resets on Monday",
    "resets Dec 23, 3pm (Mars/Olympus)", "", null]) assert.equal(at(text), null, String(text));
  assert.equal(at("try again at 3", NOW, { zone }), null, "un número suelto no es una hora");
});

const line = (limits) => JSON.stringify({ timestamp: "2026-12-16T16:53:38.380Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: limits } });
const window = (used, minutes, resets) => ({ used_percent: used, window_minutes: minutes, resets_at: resets });
/** Lo que Codex 0.178.0 deja al agotarse: la última lectura del plan y, detrás, una de otro límite sin ventanas. */
const EMPTY = { limit_id: "premium", primary: null, secondary: null, plan_type: "plus" };
const reset = Date.parse("2026-12-16T18:46:38.000Z") / 1000;
const week = Date.parse("2026-12-19T04:16:38.000Z") / 1000;

test("el registro de Codex da el cupo usado y la hora exacta; la lectura vacía que sigue al corte no la borra", () => {
  const text = [line({ limit_id: "codex", primary: window(99, 300, reset), secondary: window(87, 10080, week) }), "{roto",
    line({ limit_id: "codex", primary: window(100, 300, reset), secondary: window(87, 10080, week) }), line(EMPTY)].join("\n");
  const limits = codexRateLimits(text);
  assert.deepEqual(limits.windows, [{ minutes: 300, used_percent: 100, resets_at: "2026-12-16T18:46:38.000Z" }, { minutes: 10080, used_percent: 87, resets_at: "2026-12-19T04:16:38.000Z" }]);
  assert.equal(limits.observed_at, "2026-12-16T16:53:38.380Z");
  const now = Date.parse("2026-12-16T16:53:39.000Z");
  assert.equal(exhaustedUntil(limits, now), "2026-12-16T18:46:38.000Z", "la ventana agotada, no la semanal que aún tiene cupo");
  assert.equal(exhaustedUntil({ windows: limits.windows.map((entry) => ({ ...entry, used_percent: 100 })) }, now), "2026-12-19T04:16:38.000Z", "con las dos agotadas, la que vuelve más tarde");
  assert.equal(exhaustedUntil(limits, Date.parse("2026-12-17T00:00:00.000Z")), null, "una ventana que ya volvió no dice nada");
  assert.equal(exhaustedUntil(null, now), null);
  assert.equal(codexRateLimits(line(EMPTY)), null);
  assert.equal(codexRateLimits("texto"), null);
});

test("al cerrar un run agotado manda el dato de su registro; sin él, la hora del mensaje", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "nilo cupo codex "));
  t.after(() => rm(home, { recursive: true, force: true }));
  const session = "01a27fb9-9b2b-7f10-b626-cf8e04b1d95d";
  const now = Date.parse("2026-12-16T16:53:39.000Z");
  const stdout = [{ type: "thread.started", thread_id: session }, { type: "turn.failed", error: { message: "You've hit your usage limit. Try again in 9 hours." } }].map((event) => JSON.stringify(event)).join("\n");
  const close = () => runEnding(EXTERNAL_AGENTS.codex, { access: "read", result: { code: 1, stdout, stderr: "" }, structured: parseStructured("codex-jsonl", stdout), env: { CODEX_HOME: home }, now });
  assert.equal((await close()).resets_at, "2026-12-17T01:53:39.000Z", "sin registro, el texto");
  // La sesión empezó otro día: el fichero está en la carpeta del día en que nació.
  const directory = join(home, "sessions", "2026", "12", "14");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `rollout-2026-12-14T16-40-10-${session}.jsonl`), [line({ primary: window(100, 300, reset), secondary: window(87, 10080, week) }), line(EMPTY)].join("\n"));
  assert.deepEqual(await close(), { status: "EXHAUSTED", message: "You've hit your usage limit. Try again in 9 hours.", resets_at: "2026-12-16T18:46:38.000Z" });
  assert.equal(classifyEnding({ access: "read", result: { code: 1, stderr: "resets Dec 22, 3am (UTC)" }, patterns: { EXHAUSTED: /resets/ }, now }).resets_at, "2026-12-22T03:00:00.000Z");
});
