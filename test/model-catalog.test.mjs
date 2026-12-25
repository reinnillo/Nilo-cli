import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexCatalog } from "./support/codex-home.mjs";
import { CANONICAL_CONFIG, applyInstallPlan, buildInstallPlan } from "#install/install";
import { roleMatrixDoctor } from "#agents/agents";
import { nextAction } from "#work/next";
import { validateProject } from "#validation/validate";
import { checkCliCommand } from "#cli/arguments";
import { modelClass } from "#agents/model-catalog";
import { DELEGATE_ROLE_IDS, ROLE_IDS } from "#agents/roles";
import { modelProfileProblems, projectRoleProfile, setModelProfile, showModelProfile } from "#agents/model-profile";

/**
 * MD1, 1.6.1: el perfil dice la gama que quiere el propietario; qué modelo es
 * hoy esa gama lo dice el catálogo de la CLI del proveedor, no una versión de Nilo.
 * MD2: si cambia el nombre de la gama, Nilo lo avisa y el propietario la asigna.
 */

const BUNDLED = { economico: "gpt-6-luna", equilibrado: "gpt-6.2-sol", "maxima-calidad": "gpt-6.3-astra" };

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo catalogo "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  t.after(() => codexCatalog(null));
  const root = join(parent, "proyecto");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Catálogo" }));
  return root;
}

test("cada perfil pide el modelo vigente de su gama según el catálogo de Codex, en todos los roles (MD1)", async (t) => {
  const root = await project(t);
  codexCatalog([
    { slug: "gpt-6.2-sol", priority: 7 }, { slug: "gpt-7-sol", priority: 2 }, { slug: "gpt-8-sol", priority: 1, visibility: "hide" },
    { slug: "gpt-7-astra", priority: 1 }, { slug: "gpt-6.3-astra", priority: 4 }, { slug: "gpt-7-luna", priority: 5 },
    // Una variante no es la gama, aunque lleve su nombre y vaya antes.
    { slug: "gpt-9-sol-mini", priority: 0 },
  ]);
  const current = { economico: "gpt-7-luna", equilibrado: "gpt-7-sol", "maxima-calidad": "gpt-7-astra" };
  // El que varía con el riesgo pide el de la gama de cada tramo (PF1, 1.7.3).
  await setModelProfile({ project: root, profile: "adaptativo" });
  for (const [risk, profile] of [["low", "economico"], [null, "equilibrado"], ["high", "maxima-calidad"]]) {
    for (const role of DELEGATE_ROLE_IDS) assert.equal((await projectRoleProfile(root, "codex", role, { risk })).model, current[profile], `adaptativo/${role}/${risk}`);
  }
  for (const profile of Object.keys(current)) {
    await setModelProfile({ project: root, profile });
    for (const role of ROLE_IDS) assert.equal((await projectRoleProfile(root, "codex", role)).model, current[profile], `${profile}/${role}`);
  }
  const shown = await showModelProfile({ project: root });
  assert.deepEqual([shown.matrix.codex.developer.family, shown.matrix.codex.developer.resolved_from], ["astra", "catalog"]);
  assert.equal(shown.codex_session.recommended.model, "gpt-7-astra");
});

test("si cambia la forma de nombrar y conserva la gama, se sigue encontrando (MD1)", async (t) => {
  const root = await project(t);
  for (const slug of ["sol-7", "gpt7-sol", "gpt-7.5-sol", "gpt-sol-2027"]) {
    codexCatalog([{ slug, priority: 1 }]);
    assert.equal((await projectRoleProfile(root, "codex", "developer")).model, slug);
  }
});

test("sin catálogo, ilegible, vacío o con otra forma, vale el modelo que trae Nilo (MD1)", async (t) => {
  const root = await project(t);
  const cases = { ausente: null, ilegible: "{", vacío: [], "otra forma": JSON.stringify({ models: { sol: "gpt-7-sol" } }), "sin nombres": JSON.stringify({ models: [null, 3, { slug: 7 }] }) };
  for (const [name, catalog] of Object.entries(cases)) {
    codexCatalog(catalog);
    for (const profile of Object.keys(BUNDLED)) {
      await setModelProfile({ project: root, profile });
      const resolved = await projectRoleProfile(root, "codex", "developer");
      assert.deepEqual([resolved.model, resolved.resolved_from], [BUNDLED[profile], "bundled"], `${name}/${profile}`);
    }
  }
});

test("un modelo que el propietario fijó no se mueve; una gama, sí (MD1)", async (t) => {
  const root = await project(t);
  codexCatalog([{ slug: "gpt-7-sol", priority: 1 }, { slug: "gpt-6.1-sol", priority: 6 }, { slug: "gpt-7-terra", priority: 3 }]);
  await setModelProfile({ project: root, role: "auditor", model: "gpt-6.1-sol" });
  await setModelProfile({ project: root, role: "explorer", model: "terra" });
  const pinned = await projectRoleProfile(root, "codex", "auditor");
  assert.deepEqual([pinned.model, pinned.resolved_from, pinned.family, pinned.source.model], ["gpt-6.1-sol", "pinned", undefined, "owner"]);
  const family = await projectRoleProfile(root, "codex", "explorer");
  assert.deepEqual([family.model, family.family, family.source.model], ["gpt-7-terra", "terra", "owner"]);
  assert.equal((await projectRoleProfile(root, "claude", "explorer")).model, "sonnet", "una gama de Codex no es de Claude");
});

test("el esfuerzo se ajusta al mayor que admite el modelo, y se dice (MD1)", async (t) => {
  const root = await project(t);
  await setModelProfile({ project: root, profile: "maxima-calidad" });
  const effort = async (efforts) => { codexCatalog([{ slug: "gpt-7-astra", priority: 1, efforts }]); const { thinking, source } = await projectRoleProfile(root, "codex", "developer"); return [thinking, source.effort]; };
  assert.deepEqual(await effort(["low", "medium", "high", "xhigh", "ultra"]), ["xhigh", "profile"]);
  assert.deepEqual(await effort(["low", "medium", "high"]), ["high", "model-limit"]);
  assert.deepEqual(await effort(["max"]), ["max", "model-limit"], "si sólo admite más, el menor que admite");
  assert.deepEqual(await effort(["turbo"]), ["xhigh", "profile"], "esfuerzos que Nilo no conoce no deciden");
  assert.deepEqual(await effort(undefined), ["xhigh", "profile"]);
});

test("la clase sale de la gama: un modelo nuevo la tiene y uno de gama desconocida no (MD1)", () => {
  const classes = { claude: { heavy: ["opus", "fable", "claude-opus-5-5", "claude-fable-5-2", "claude-opus-9[1m]", "opus[1m]"], light: ["sonnet", "haiku", "claude-sonnet-5-6", "claude-3-5-sonnet-20241022"],
    unknown: ["claude-mythos-1", "constructor", null] },
  codex: { heavy: ["astra", "sol", "gpt-7-sol", "gpt-6.3-astra"], light: ["terra", "luna", "gpt-9-luna"], unknown: ["gpt-reserve", "gpt-7", "gpt-7-sol-mini", "opus", "toString"] } };
  for (const [provider, byClass] of Object.entries(classes)) {
    for (const [expected, models] of Object.entries(byClass)) for (const model of models) assert.equal(modelClass(provider, model), expected, `${provider} ${model}`);
  }
});

test("fable vale en Claude y un nombre desconocido se rechaza (MD1)", async (t) => {
  const root = await project(t);
  await setModelProfile({ project: root, role: "hack", model: "fable" });
  assert.equal((await projectRoleProfile(root, "claude", "hack")).model, "fable");
  for (const model of ["gpt-4", "gpt-7-sol-mini", "claude-opus-5-5", "mythos", ""]) {
    assert.match(modelProfileProblems({ roles: { developer: { model } } }).join(), /no es un modelo admitido/, model);
  }
});

test("ROLES.md nombra la gama, no el modelo de esta máquina; lo fijado, tal cual (MD1)", async (t) => {
  const root = await project(t);
  await setModelProfile({ project: root, role: "auditor", model: "gpt-6.1-sol" });
  const read = () => readFile(join(root, ".Nilo", "ROLES.md"), "utf8");
  const before = await read();
  assert.match(before, /\| developer \| codex \| sol \| high \|/);
  assert.match(before, /\| auditor \| codex \| gpt-6.1-sol \| medium \|/);
  codexCatalog([{ slug: "gpt-7-sol", priority: 1, efforts: ["low"] }]);
  await setModelProfile({ project: root, profile: "equilibrado" });
  assert.equal(await read(), before);
});

test("una gama que el proveedor deja de ofrecer se avisa, corre con su relevo o con el modelo por defecto, y se asigna con un comando (MD2)", async (t) => {
  const root = await project(t);
  await setModelProfile({ project: root, profile: "maxima-calidad" });
  const resolve = async () => { const { model, resolved_from: from } = await projectRoleProfile(root, "codex", "developer"); return [model, from]; };
  // El proveedor declara el relevo.
  codexCatalog([{ slug: "nova-8", priority: 1 }, { slug: "gpt-6.3-astra", priority: 9, visibility: "hide", upgrade: { model: "nova-8", retirement_at: "2027-03-01T00:00:00Z" } }]);
  assert.deepEqual(await resolve(), ["nova-8", "successor"]);
  // Y si no lo declara, no se elige uno parecido.
  codexCatalog([{ slug: "nova-8", priority: 1 }, { slug: "gpt-9-sol", priority: 2 }]);
  assert.deepEqual(await resolve(), [null, "default"]);
  const [notice] = (await nextAction({ project: root })).model_notices;
  assert.deepEqual([notice.kind, notice.family, notice.model], ["family-missing", "astra", null]);
  assert.deepEqual(notice.offered, ["nova-8", "gpt-9-sol"]);
  assert.equal(notice.command, "nilo profile:set --provider codex --family astra --model nova");
  assert.equal(checkCliCommand(notice.command).ok, true);
  const doctor = await roleMatrixDoctor(root);
  assert.deepEqual(doctor.errors.filter((error) => error.startsWith("model matrix")), [], "avisa, no lo da por un hueco de la tabla");
  assert.equal(doctor.model_notices[0].kind, "family-missing");

  await setModelProfile({ project: root, provider: "codex", family: "astra", model: "nova" });
  assert.deepEqual(await resolve(), ["nova-8", "assigned"]);
  assert.match(await readFile(join(root, ".Nilo", "ROLES.md"), "utf8"), /\| developer \| codex \| astra \(nova\) \| xhigh \|/);
  assert.equal((await nextAction({ project: root })).model_notices, undefined);
  // La gama asignada sigue también a sus modelos nuevos.
  codexCatalog([{ slug: "nova-9", priority: 1 }, { slug: "nova-8", priority: 2 }]);
  assert.deepEqual(await resolve(), ["nova-9", "assigned"]);
  assert.deepEqual((await validateProject(root)).errors, []);
  await setModelProfile({ project: root, provider: "codex", family: "astra", clear: true });
  assert.equal((await showModelProfile({ project: root })).models, undefined);
});

test("una gama nueva se informa, se declara y vale para un rol; sin declarar se rechaza diciendo cómo (MD2)", async (t) => {
  const root = await project(t);
  codexCatalog([{ slug: "gpt-6.2-sol", priority: 2 }, { slug: "gpt-7-vega", priority: 1 }]);
  assert.deepEqual((await showModelProfile({ project: root })).new_families.map(({ family, command }) => [family, command]),
    [["vega", "nilo profile:set --provider codex --family vega --model vega"]]);
  assert.equal((await nextAction({ project: root })).model_notices, undefined, "una gama nueva no pide nada");
  await assert.rejects(setModelProfile({ project: root, role: "hack", model: "vega" }), /una gama nueva se declara antes con nilo profile:set --provider/);
  await setModelProfile({ project: root, provider: "codex", family: "vega", model: "vega" });
  await setModelProfile({ project: root, role: "hack", model: "vega" });
  assert.equal((await projectRoleProfile(root, "codex", "hack")).model, "gpt-7-vega");
  assert.equal((await showModelProfile({ project: root })).new_families, undefined);
  // En Claude, un alias nuevo.
  await setModelProfile({ project: root, provider: "claude", family: "mythos", model: "mythos" });
  await setModelProfile({ project: root, role: "auditor", model: "mythos" });
  assert.equal((await projectRoleProfile(root, "claude", "auditor")).model, "mythos");
});

test("un modelo fijado que se retira o no existe se avisa sin cambiarlo (MD2)", async (t) => {
  const root = await project(t);
  codexCatalog([{ slug: "gpt-6.2-sol", priority: 1 }, { slug: "gpt-5.6-sol", priority: 9, visibility: "hide", upgrade: { model: "gpt-6.2-sol", retirement_at: "2026-12-23T20:00:00Z" } }]);
  await setModelProfile({ project: root, role: "developer", model: "gpt-5.6-sol" });
  await setModelProfile({ project: root, role: "explorer", model: "gpt-62-sol" });
  assert.equal((await projectRoleProfile(root, "codex", "developer")).model, "gpt-5.6-sol");
  const notices = (await nextAction({ project: root })).model_notices;
  assert.deepEqual(notices.map(({ kind, roles, command }) => [kind, roles, command]), [
    ["model-retiring", ["developer"], "nilo profile:set --role developer --model sol"],
    ["model-unlisted", ["explorer"], "nilo profile:set --role explorer --model sol"]]);
  assert.match(notices[0].detail, /2026-12-23/);
  // Los roles que no ejecuta Codex no avisan en next.
  for (const role of ["developer", "explorer"]) await setModelProfile({ project: root, role, executor: "claude" });
  assert.equal((await nextAction({ project: root })).model_notices, undefined);
  codexCatalog(null);
  assert.equal((await showModelProfile({ project: root })).model_notices, undefined, "sin catálogo no se afirma nada");
});

test("una asignación inválida se rechaza sin escribirla (MD2)", async (t) => {
  const root = await project(t);
  for (const [input, expected] of [
    [{ provider: "gemini", family: "pro", model: "pro" }, /no es un proveedor/], [{ provider: "codex", family: "opus", model: "nova" }, /es una gama de claude/],
    [{ provider: "codex", family: "gpt-7", model: "nova" }, /una sola palabra/], [{ provider: "codex", family: "astra", model: "nova; rm" }, /no es una gama ni un modelo/],
    [{ provider: "claude", family: "opus", model: "claude-opus-5-5" }, /no es un alias de Claude/], [{ provider: "codex", family: "astra" }, /PROFILE-SET-FAMILY/],
    [{ family: "astra", model: "nova" }, /PROFILE-SET-FAMILY/], [{ provider: "codex", family: "astra", model: "nova", role: "hack" }, /PROFILE-SET-FAMILY/]]) {
    await assert.rejects(setModelProfile({ project: root, ...input }), expected, JSON.stringify(input));
  }
  assert.equal((await showModelProfile({ project: root })).models, undefined);
});

test("upgrade y validate conservan todo lo que el esquema deja elegir en agent_runtime (MD2)", async () => {
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/config.schema.json", import.meta.url), "utf8"));
  assert.deepEqual([...Object.keys(CANONICAL_CONFIG.agentRuntime), ...CANONICAL_CONFIG.projectAgentRuntime].sort(), Object.keys(schema.properties.agent_runtime.properties).sort());
});
