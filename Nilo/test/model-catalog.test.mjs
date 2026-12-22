import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexCatalog } from "./support/codex-home.mjs";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { modelClass } from "#agents/model-catalog";
import { MODEL_PROFILES, ROLE_IDS } from "#agents/roles";
import { modelProfileProblems, projectRoleProfile, setModelProfile, showModelProfile } from "#agents/model-profile";

/**
 * MD1, 1.6.1: el perfil dice la gama que quiere el propietario; qué modelo es
 * hoy esa gama lo dice el catálogo de la CLI del proveedor, no una versión de Nilo.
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
  for (const profile of MODEL_PROFILES) {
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
    for (const profile of MODEL_PROFILES) {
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
