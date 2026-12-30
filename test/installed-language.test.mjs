import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { roleMatrixDoctor } from "#agents/agents";
import { nativeProfilesPlan } from "#agents/native-profiles";
import { roleContractBlock, ownerDecisionBlock } from "#agents/roles";
import { inEveryLanguage, toAgent, toOwner } from "#core/texts";
import { reachableRemedy } from "#governance/project-guards";
import { proyecto } from "./support/code-cycle.mjs";
import "./support/without-agents.mjs";

/**
 * ID1 (1.8.5): lo que Nilo instala se reconoce en cualquiera de sus idiomas. La terminal de ITResolve hablaba a los agentes en
 * español y el chat, que no recibe esa variable, en inglés: cada uno daba por desfasado lo que había escrito el otro.
 */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function installed(t, language) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-installed-language-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "shop");
  const nilo = (spoken, ...args) => new Promise((done) => {
    execFile(process.execPath, [CLI, ...args, "--project", root],
      { cwd: root, encoding: "utf8", env: { ...process.env, NILO_HOME: join(parent, "home"), NILO_AGENT: "1", NILO_AGENT_LANG: spoken, NO_COLOR: "1" } },
      (error, stdout, stderr) => done({ status: error?.code ?? 0, text: stdout + stderr }));
  });
  // La prueba instaló en su idioma: se quita, para que lo escriba quien habla el que se pide.
  for (const path of ["AGENTS.md", ".Nilo/ROLES.md", ".Nilo/ownership.json", ".Nilo/roles", ".Nilo/prompts", ".claude/agents"]) await rm(join(root, path), { recursive: true, force: true });
  const upgraded = await nilo(language, "upgrade", "--apply");
  assert.equal(upgraded.status, 0, upgraded.text);
  return { root, nilo };
}

/** Todo lo que instala Nilo para los agentes. */
async function written(root) {
  const inside = async (folder) => (await readdir(join(root, folder))).map((name) => `${folder}/${name}`);
  const paths = ["AGENTS.md", "CLAUDE.md", ".Nilo/ROLES.md", ".Nilo/ownership.json", ".Nilo/roles/catalog.json", ...await inside(".Nilo/prompts"), ...await inside(".claude/agents")];
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await readFile(join(root, path), "utf8")])));
}

for (const [language, other] of [["es", "en"], ["en", "es"]]) {
  test(`instalado en ${language} y mirado en ${other}, todo está bien y actualizar no lo reescribe`, async (t) => {
    const { root, nilo } = await installed(t, language);
    const before = await written(root);
    const contract = inEveryLanguage(() => roleContractBlock("developer"))[language === "es" ? 0 : 1];
    assert.ok(before[".Nilo/prompts/developer.md"].includes(contract), `está en ${language}`);
    for (const spoken of [language, other]) {
      const [roles, doctor, next] = await Promise.all([["roles:doctor"], ["doctor"], ["next"]].map((args) => nilo(spoken, ...args)));
      assert.equal(roles.status, 0, roles.text);
      assert.match(doctor.text, /PASS agent-integration|"agent-integration",\s*"status":\s*"PASS"/, spoken);
      assert.doesNotMatch(next.text, /AGENT-INTEGRATION-STALE|AGENT-HOOKS-DRIFT/, spoken);
    }
    const again = await nilo(other, "upgrade", "--apply");
    assert.equal(again.status, 0, again.text);
    assert.deepEqual(await written(root), before);
  });
}

test("un fichero cambiado a mano, o mitad en un idioma y mitad en otro, se sigue viendo", async (t) => {
  const { root } = await installed(t, "en");
  assert.deepEqual((await roleMatrixDoctor(root)).errors, []);
  const prompt = join(root, ".Nilo/prompts/developer.md");
  const text = await readFile(prompt, "utf8");
  const [es, en] = inEveryLanguage(() => ownerDecisionBlock("developer"));
  assert.ok(text.includes(en));
  await writeFile(prompt, text.replace(en, es));
  assert.equal((await roleMatrixDoctor(root)).errors.length, 1, "una mezcla no es lo que escribe Nilo");
  await writeFile(prompt, text);
  const profile = join(root, ".claude/agents/nilo-developer.md");
  await writeFile(profile, `${await readFile(profile, "utf8")}\notra regla\n`);
  assert.deepEqual((await nativeProfilesPlan(root)).write.map((entry) => entry.role), ["developer"]);
  const catalog = join(root, ".Nilo/roles/catalog.json");
  const roles = JSON.parse(await readFile(catalog, "utf8"));
  roles.roles.developer.forbidden = [];
  await writeFile(catalog, JSON.stringify(roles));
  assert.equal((await roleMatrixDoctor(root)).errors.length, 1);
});

test("comparar en cada idioma no cambia en cuál se habla", async () => {
  const [es, en] = inEveryLanguage(() => toAgent(() => roleContractBlock("auditor")));
  assert.notEqual(es, en);
  assert.deepEqual(inEveryLanguage(() => toOwner(() => roleContractBlock("auditor"))), [es, en]);
  assert.deepEqual(await Promise.all(inEveryLanguage(async () => { await null; return roleContractBlock("auditor"); })), [es, en], "también si tarda");
  assert.ok([es, en].includes(roleContractBlock("auditor")));
});

test("en el chat, un aviso que se arregla en lo protegido va para el propietario y sin orden", () => {
  for (const command of ["nilo agents:integration --apply", "nilo agents:hooks:sync --apply", "nilo upgrade", "nilo git:hooks:install --apply"]) {
    const notice = { code: "X", detail: "falta algo", command, cause: { code: "agent-integration" } };
    assert.deepEqual(reachableRemedy(notice, { walled: false }), notice);
    const inside = reachableRemedy(notice, { walled: true });
    assert.equal(inside.command, undefined);
    assert.equal(inside.owner_decision, true);
    assert.match(inside.detail, /^falta algo\. Desde el chat no se puede arreglar/);
    assert.ok(inside.detail.includes(command), "y dice qué correr fuera");
  }
  const other = { code: "Y", detail: "x", command: "nilo failures:list" };
  assert.deepEqual(reachableRemedy(other, { walled: true }), other);
  assert.deepEqual(reachableRemedy({ code: "Z", detail: "x" }, { walled: true }), { code: "Z", detail: "x" });
});
