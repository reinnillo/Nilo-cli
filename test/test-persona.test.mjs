import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { delicateAction } from "#governance/delicate-actions";
import { validateProject } from "#validation/validate";
import { checkPersona, configurePersona, sessionCover, withPersonaSession } from "#execution/test-persona";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { proyecto } from "./support/code-cycle.mjs";

/** PP1 (1.8.0): Nilo entra en el sistema real con una cuenta declarada; su sesión no sale en ningún sitio y sin permiso no se saca. */

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0aXR1bGFyLWRlLXBydWViYSJ9.c2lnbmF0dXJhLWRlLXBydWViYQ";

async function setup(t, body = `console.log(${JSON.stringify(TOKEN)})`) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-persona-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "persona");
  await writeFile(join(root, "sesion.cjs"), body);
  const configured = await configurePersona({ project: root, label: "Titular de prueba", scope: "ver facturas de prueba", command: "node sesion.cjs" });
  const answer = async (choice = AUTHORIZE) => answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await readHumanGate(root, PROJECT_GATE)).questions.at(-1).id, choice });
  const left = async () => (await readdir(join(harnessPaths(root).runtime, "persona")).catch(() => []));
  return { root, configured, answer, left };
}

test("sin permiso no saca la sesión, cambiar algo lo vuelve a pedir y lo desatendido no lo pide", async (t) => {
  const { root, configured, answer } = await setup(t, 'require("node:fs").writeFileSync("corrio", ""); console.log("una-sesion-cualquiera")');
  assert.equal(configured.authorization.status, "pending");
  await assert.rejects(checkPersona({ project: root }), /HUMAN-GATE-AUTHORIZATION-PENDING/);
  assert.ok(!existsSync(join(root, "corrio")));
  await answer(DENY);
  await assert.rejects(checkPersona({ project: root }), /HUMAN-GATE-DENIED/);
  for (const change of [{ command: "node sesion.cjs --otra" }, { label: "Otra cuenta" }, { scope: "borrar facturas" }]) {
    const before = (await readHumanGate(root, PROJECT_GATE)).questions.length;
    assert.equal((await configurePersona({ project: root, ...change })).authorization.status, "pending", JSON.stringify(change));
    assert.equal((await readHumanGate(root, PROJECT_GATE)).questions.length, before + 1);
    await answer();
    assert.equal((await configurePersona({ project: root })).authorization.status, "authorized");
  }
  assert.equal((await checkPersona({ project: root, env: { ...process.env, [UNATTENDED_ENV]: "1" } })).status, "PASS", "con el permiso dado, lo desatendido la usa");
  const config = JSON.parse(await readFile(harnessPaths(root).config, "utf8"));
  config.test_persona.session_command = "node otra.cjs";
  await writeFile(harnessPaths(root).config, JSON.stringify(config));
  const questions = (await readHumanGate(root, PROJECT_GATE)).questions.length;
  await assert.rejects(checkPersona({ project: root, env: { ...process.env, [UNATTENDED_ENV]: "1" } }), /no lo pide/);
  assert.equal((await readHumanGate(root, PROJECT_GATE)).questions.length, questions);
});

test("la sesión no sale en ninguna forma, su fichero sólo existe mientras se usa y nadie lo lee", async (t) => {
  const { root, answer, left } = await setup(t);
  await answer();
  assert.doesNotMatch(JSON.stringify(await checkPersona({ project: root })), /eyJ/);
  assert.deepEqual((await validateProject(root)).errors.filter((line) => /config/.test(line)), []);
  const old = join(harnessPaths(root).runtime, "persona", "999999999-vieja");
  await mkdir(old, { recursive: true });
  let seen;
  await withPersonaSession(root, async ({ file, hide }) => {
    seen = file;
    assert.equal(await readFile(file, "utf8"), TOKEN);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(hide(`a ${TOKEN} b ${encodeURIComponent(TOKEN)} ${TOKEN.split(".")[1]}`), "a [SESIÓN] b [SESIÓN] [SESIÓN]");
    for (const reader of ["cat", "head -c 10", "cp"]) assert.equal(delicateAction(`${reader} ${file.replaceAll("\\", "/")}`, { root }).class, "secrets");
  });
  assert.ok(!existsSync(seen));
  await assert.rejects(withPersonaSession(root, async () => { throw new Error(`falló con ${TOKEN}`); }), (error) => !error.message.includes("eyJ") && /\[SESIÓN\]/.test(error.message));
  assert.deepEqual(await left(), [], "tampoco queda la de una que murió");
});

test("si la orden falla o no da sesión se dice por qué, sin lo que haya escrito", async (t) => {
  const { root, answer, left } = await setup(t, `console.log(${JSON.stringify(TOKEN)}); console.error("no hay cuenta ${TOKEN}"); process.exit(3)`);
  await answer();
  await assert.rejects(checkPersona({ project: root }), (error) => /PERSONA-SESSION-FAILED.*código 3.*no hay cuenta/.test(error.message) && !error.message.includes("eyJ"));
  await writeFile(join(root, "sesion.cjs"), "");
  await assert.rejects(checkPersona({ project: root }), /PERSONA-SESSION-EMPTY/);
  assert.deepEqual(await left(), []);
  await assert.rejects(configurePersona({ project: root, command: "entrar --password=supersecreta1" }), /PERSONA-SECRET-WRITTEN/);
});

test("una sesión en JSON, cookie o cabecera se tapa por piezas, y no lo que no es secreto", () => {
  const value = "s3cr3to-muy-largo-de-cookie";
  const state = sessionCover(JSON.stringify({ cookies: [{ name: "sesion", value, domain: "app.mi-empresa-de-ejemplo.com" }], origins: [{ origin: "https://app.mi-empresa-de-ejemplo.com", localStorage: [{ name: "token", value: `"${TOKEN}"` }] }] }));
  assert.equal(state.hide(`en app.mi-empresa-de-ejemplo.com: ${value} y ${TOKEN}`), "en app.mi-empresa-de-ejemplo.com: [SESIÓN] y [SESIÓN]");
  for (const session of [`Cookie: sesion=${value}; Path=/`, `Bearer ${value}`, `export TOKEN='${value}'`]) assert.ok(!sessionCover(session).hide(`x ${value} y`).includes("s3cr3to"), session);
  assert.ok(state.within(Buffer.from(`PNG ${value}`)) && !state.within(Buffer.from("PNG limpio")));
});
