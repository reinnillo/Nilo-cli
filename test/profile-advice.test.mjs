import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { readJson } from "#core/json";
import { projectRoleProfile, setModelProfile, showModelProfile } from "#agents/model-profile";
import { DELEGATE_ROLE_IDS, providerRoleProfile } from "#agents/roles";
import { recordAccountLimits } from "#runtime/account-limits";
import { MIN_UNITS, adviceFrom, profileAdvice } from "#runtime/profile-advice";
import { usageView } from "#view/usage-view";
import { validateProject } from "#validation/validate";

/** PF2 (1.7.3): qué configuración rinde más con las medidas del proyecto, y el ahorro al quedar poco cupo. */
const NOW = new Date("2026-12-23T12:00:00.000Z");

async function setup(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo consejo "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const previous = Object.fromEntries(["NILO_HOME", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"].map((key) => [key, process.env[key]]));
  process.env.NILO_HOME = join(parent, "nilo-home");
  delete process.env.NILO_ACCOUNT_CLAUDE; delete process.env.NILO_ACCOUNT_CODEX;
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const root = join(parent, "proyecto");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Consejo" }));
  return root;
}

/** Medidas de prueba: por configuración, cuántas units, lo que gastó cada intento y cuántos hicieron falta. */
function measured(groups) {
  const units = new Map(), rounds = new Map(), entries = [];
  let id = 0;
  for (const { model, effort = "medium", role = "developer", provider = "claude", risk = "medium", count = MIN_UNITS, tokens, attempts = 1, cost = null, status = "DONE", audit = 0 } of groups) {
    for (let index = 0; index < count; index += 1) {
      const unit = `U-${id += 1}`;
      units.set(unit, { status, risk, block: null });
      rounds.set(unit, [attempts]);
      const entry = { provider, unit, recorded_at: "2026-12-20T10:00:00.000Z", cost_usd: cost, tokens: { input: tokens, output: 0 } };
      for (let attempt = 0; attempt < attempts; attempt += 1) entries.push({ ...entry, role, model, effort });
      if (audit) entries.push({ ...entry, role: "auditor", model: "claude-opus-5-5", effort: "medium", tokens: { input: audit, output: 0 } });
    }
  }
  return { entries, outcomes: { units, rounds }, now: NOW };
}
const verdicts = (advice) => advice.compared.map((row) => [row.role, row.risk, row.provider, row.verdict]);

test("propone el que gasta menos hasta terminar, no el que gasta menos por intento", async (t) => {
  const root = await setup(t);
  // Lo de ahora (sonnet medium) gasta 40.000 por intento y necesita tres; sonnet high, 90.000 y uno.
  const advice = await adviceFrom(root, measured([{ model: "claude-sonnet-5-5", tokens: 40_000, attempts: 3 }, { model: "claude-sonnet-5-5", effort: "high", tokens: 90_000 }]));
  assert.equal(advice.status, "proposals");
  const [proposal] = advice.proposals;
  assert.deepEqual([proposal.command, proposal.saving_percent, proposal.measured_in], ["nilo profile:set --role developer --risk medium --model sonnet --effort high", 25, "tokens"]);
  assert.match(proposal.why, /25 % menos hasta terminar.*5 y 5 units.*0,0 vueltas por unit frente a 2,0/);
  assert.deepEqual(proposal.configurations.map((entry) => [entry.effort, entry.tokens, entry.returns, entry.current]), [["high", 90_000, 0, false], ["medium", 120_000, 2, true]]);
  // Lo que provoca en los demás también cuenta: el barato que obliga a auditar más, no lo es.
  const audited = await adviceFrom(root, measured([{ model: "claude-sonnet-5-5", tokens: 50_000 }, { model: "claude-sonnet-5-5", effort: "low", tokens: 30_000, audit: 60_000 }]));
  assert.deepEqual(verdicts(audited), [["developer", "medium", "claude", "keep"]]);
  // Aceptarla es correr su comando: después, eso es lo que se usa.
  await setModelProfile({ project: root, role: "developer", risk: "medium", model: "sonnet", effort: "high" });
  assert.equal((await adviceFrom(root, measured([{ model: "claude-sonnet-5-5", tokens: 40_000, attempts: 3 }, { model: "claude-sonnet-5-5", effort: "high", tokens: 90_000 }]))).status, "keep");
});

test("con pocas tareas, o que no se pueden comparar, no propone", async (t) => {
  const root = await setup(t);
  const few = await adviceFrom(root, measured([{ model: "sonnet", tokens: 90_000 }, { model: "haiku", tokens: 10_000, count: MIN_UNITS - 1 }]));
  assert.deepEqual([few.status, verdicts(few)[0][3]], ["insufficient-data", "insufficient-data"]);
  assert.match(few.why, /hacen falta 5 units/);
  assert.equal((await profileAdvice({ project: root })).status, "insufficient-data", "un proyecto nuevo");
  // Otro rol, otro riesgo u otro proveedor no se mezclan; ni lo que sigue abierto, ni una auditoría más barata.
  const apart = await adviceFrom(root, measured([{ model: "sonnet", tokens: 90_000 }, { model: "haiku", tokens: 10_000, risk: "low" }, { model: "haiku", tokens: 10_000, role: "debugger" }, { model: "gpt-6-luna", provider: "codex", tokens: 10_000 },
    { model: "haiku", tokens: 10_000, status: "IN_PROGRESS" }, { model: "sonnet", tokens: 1_000, role: "auditor" }]));
  assert.deepEqual([apart.proposals, apart.compared.every((row) => row.configurations.length === 1 && row.role !== "auditor")], [[], true]);
  // Una unit hecha con dos modelos o con algo sin medir queda fuera, y se dice.
  const data = measured([{ model: "sonnet", tokens: 90_000 }]);
  data.entries.push({ ...data.entries[0], model: "haiku" }, { ...data.entries[1], tokens: null });
  assert.deepEqual((await adviceFrom(root, data)).excluded, { mixed: 1, unmeasured: 1 });
  // Una diferencia pequeña es la de unas tareas con otras.
  assert.deepEqual(verdicts(await adviceFrom(root, measured([{ model: "sonnet", tokens: 100_000 }, { model: "haiku", tokens: 90_000 }]))), [["developer", "medium", "claude", "keep"]]);
});

test("a un modelo más pesado sólo invita si el proveedor informó el coste", async (t) => {
  const root = await setup(t);
  const groups = (cost) => measured([{ model: "sonnet", tokens: 50_000, attempts: 3, cost: cost && 0.2 }, { model: "opus", effort: "high", tokens: 90_000, cost: cost && 0.4 }]);
  const blind = await adviceFrom(root, groups(null));
  assert.deepEqual([blind.proposals, blind.compared[0].verdict], [[], "heavier-model"]);
  assert.match(blind.compared[0].why, /sus tokens gastan más cupo.*no se propone/);
  const priced = await adviceFrom(root, groups(true));
  assert.deepEqual([priced.proposals[0].measured_in, priced.proposals[0].configurations.length], ["cost_usd", 2]);
});

test("el ahorro baja un nivel lo de riesgo bajo y medio al pasar el porcentaje, y vuelve al renovarse", async (t) => {
  const root = await setup(t);
  await setModelProfile({ project: root, profile: "maxima-calidad" });
  const launched = async (risk, options) => { const { model, thinking } = await projectRoleProfile(root, "claude", "developer", { risk, ...options }); return [model, thinking]; };
  const limit = (used, resets = "2099-01-01T00:00:00Z", account = "default") => recordAccountLimits({ provider: "claude", account, windows: [{ minutes: 300, used_percent: used, resets_at: resets }] });
  await limit(95);
  assert.deepEqual(await launched("medium"), ["opus", "high"], "apagado por defecto");
  await setModelProfile({ project: root, saveAt: "80" });
  assert.deepEqual((await validateProject(root)).errors, []);
  assert.deepEqual([await launched("low"), await launched("medium"), await launched("high"), await launched("critical"), await launched(null)],
    [["sonnet", "medium"], ["sonnet", "medium"], ["opus", "high"], ["opus", "high"], ["opus", "high"]]);
  const { saving, saved_from: from } = await projectRoleProfile(root, "claude", "developer", { risk: "medium" });
  assert.deepEqual([saving.used_percent, from], [95, { model: "opus", effort: "high" }]);
  assert.match(saving.why, /claude:default lleva el 95 % de su cupo y pediste ahorrar desde el 80 %/);
  assert.deepEqual((await showModelProfile({ project: root })).saving.map((entry) => entry.account), ["claude:default"]);
  // Es de la cuenta que lo corre, y sin dato no actúa.
  assert.deepEqual([await launched("medium", { account: "otra" }), (await projectRoleProfile(root, "codex", "developer", { risk: "medium" })).saving], [["opus", "high"], undefined]);
  // Lo que el propietario fijó para el rol no lo mueve.
  await setModelProfile({ project: root, role: "developer", model: "opus", effort: "max" });
  assert.deepEqual(await launched("low"), ["opus", "max"]);
  await setModelProfile({ project: root, role: "developer", clear: true });
  await limit(79); assert.deepEqual(await launched("medium"), ["opus", "high"], "por debajo del porcentaje");
  await limit(95, "2026-01-01T00:00:00Z"); assert.deepEqual(await launched("medium"), ["opus", "high"], "la ventana ya se renovó");
  await limit(95);
  await setModelProfile({ project: root, saveAt: "off" });
  assert.deepEqual([await launched("medium"), (await readJson(join(root, ".Nilo", "config.json"))).agent_runtime.save_at], [["opus", "high"], undefined]);
  for (const bad of ["0", "100", "mucho"]) await assert.rejects(setModelProfile({ project: root, saveAt: bad }), /save_at es un porcentaje entero entre 1 y 99/);
});

test("ahorrar nunca sube un modelo ni toca el riesgo alto, en ningún perfil", () => {
  const ORDER = ["haiku", "sonnet", "opus"], EFFORT = ["low", "medium", "high", "max"];
  for (const profile of ["economico", "equilibrado", "maxima-calidad", "adaptativo"]) for (const role of DELEGATE_ROLE_IDS) for (const risk of ["docs", "low", "medium", "high", "critical", "l5"]) {
    const [normal, saved] = [false, true].map((saving) => providerRoleProfile("claude", role, { profile, risk, saving }));
    const at = `${profile}/${role}/${risk}`;
    if (["high", "critical", "l5"].includes(risk)) assert.deepEqual(saved, normal, at);
    else assert.ok(ORDER.indexOf(saved.model) < ORDER.indexOf(normal.model) || (saved.model === normal.model && EFFORT.indexOf(saved.thinking) <= EFFORT.indexOf(normal.thinking)), at);
  }
});

test("la vista lleva el consejo del proyecto entero, y un filtro no lo cambia por otro", async (t) => {
  const root = await setup(t);
  assert.equal((await usageView(root)).advice.status, "insufficient-data");
  assert.equal((await usageView(root, { role: "developer" })).advice, undefined);
});
