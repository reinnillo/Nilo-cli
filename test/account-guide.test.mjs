import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { render, terminal } from "#core/terminal";
import { guideAccounts, offerGuide } from "#autonomy/account-guide";
import { accountProposal, answerAccountOffer, offerDue, pendingOffer } from "#autonomy/account-offer";
import { connectAccount } from "#autonomy/accounts";
import { accountEnvironmentPath, canonicalAccount, machinePaths, readRegistry } from "#autonomy/machine";
import { fakeClis } from "./support/fake-cli.mjs";

/** CU6 (1.7.4): Nilo guía para conectar otra cuenta por un año y dar ese año a la ya iniciada; saltarlo se recuerda. */
const NOW = new Date("2026-12-23T12:00:00Z");
const token = (name) => `sk-ant-oat01-${name}-${"x".repeat(90)}`;
const DAY = 86_400_000;

async function machine(t, clis = ["claude"], more = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo guia "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const fake = await fakeClis(directory, clis);
  const env = { ...fake.env, NILO_HOME: join(directory, "nilo home"), HOME: join(directory, "home"), USERPROFILE: join(directory, "home"), FAKE_CLI_EMAIL: "Ana.Ruiz@example.invalid", ...more };
  for (const key of ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDECODE"]) if (!(key in more)) delete env[key];
  await mkdir(env.HOME, { recursive: true });
  return env;
}
/** El propietario: contesta en orden (una respuesta de más es Ctrl+C) y pega un token cada vez que se le abre el fichero. */
function owner(env, answers, pasted = []) {
  const seen = []; const asked = []; const tokens = [...pasted];
  const screen = terminal({ columns: 100 }, { env: { NO_COLOR: "1", WT_SESSION: "1" } });
  const ui = { terminal: screen, say: (blocks) => seen.push(render(blocks, screen)), print: (text) => seen.push(text),
    async ask(question) { if (/Enter/.test(question)) return ""; asked.push(question); const answer = answers.shift(); if (typeof answer !== "string") throw Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }); return answer; } };
  const opened = [];
  const connect = (options) => connectAccount({ ...options, now: NOW, interactive: async (command, args) => { opened.push([command, ...args].join(" ")); return 0; },
    editor: async (path) => writeFile(path, (await readFile(path, "utf8")).replace("OAUTH_TOKEN=", `OAUTH_TOKEN=${tokens.shift() ?? ""}`)) });
  return { ui, connect, asked, opened, text: () => seen.join("\n").replace(/\s+/g, " "), guide: () => guideAccounts({ ui, env, connect }) };
}

test("con una sola cuenta iniciada, la guía conecta la otra y da un año a la iniciada sin escribir ninguna orden", async (t) => {
  const env = await machine(t);
  // Otra cuenta con el nombre sugerido, la iniciada con el suyo, y que las terminales se queden como están.
  const me = owner(env, ["1", "", "2", "", "", "2"], [token("otra"), token("mia")]);
  assert.deepEqual(await me.guide(), { status: "connected", connected: ["claude:personal", "claude:ana.ruiz"] });
  assert.deepEqual(me.opened, ["claude setup-token", "claude setup-token"]);
  const text = me.text();
  for (const expected of [/Ana\.Ruiz@example\.invalid iniciada/, /Ninguna conectada en Nilo todavía/, /comprueba que ha entrado en claude\.ai con Ana\.Ruiz@example\.invalid\. Si está en otra, cambia ahora/, /claude:personal está conectada, hasta el 2027-12-23/,
    /claude:ana\.ruiz ya tiene acceso por un año/, /dejan de funcionar Remote Control y los conectores de claude\.ai/, /nilo account:use ana\.ruiz/]) assert.match(text, expected);
  assert.doesNotMatch(text, /sk-ant-oat01-/);
  const registry = await readRegistry(env);
  assert.equal(canonicalAccount(registry, "claude:default"), "claude:ana.ruiz", "es la misma cuenta: al repartir cuenta una vez");
  assert.equal(registry.principal, undefined, "por defecto nada cambia en las terminales");
  assert.equal(await exists(join(env.NILO_HOME, "account.sh")), false);
  // Otra vez: la iniciada ya tiene su año y no se vuelve a ofrecer.
  const again = owner(env, ["2"]);
  assert.deepEqual(await again.guide(), { status: "unchanged", connected: [] });
  assert.match(again.text(), /con acceso por un año como claude:ana\.ruiz/); assert.doesNotMatch(again.text(), /Dar un año/);
});

test("si lo pide, las terminales entran también con el acceso de un año, y si Nilo no sabe preparar la suya se le da la línea", async (t) => {
  const env = await machine(t);
  const me = owner(env, ["2", "mia", "s", "2"], [token("mia")]);
  assert.deepEqual((await me.guide()).connected, ["claude:mia"]);
  assert.equal((await readRegistry(env)).principal.claude, "mia");
  assert.match(me.text(), /añade esta línea, una sola vez, a tu perfil/);
});

test("un nombre que ya existe no pisa su token, un fallo deja seguir y dejarlo a medias conserva lo conectado", async (t) => {
  const env = await machine(t);
  const me = owner(env, ["1", "trabajo", "1", "Trabajo", "con espacios", "default", "casa"], [token("uno"), token("dos")]);
  assert.deepEqual(await me.guide(), { status: "connected", connected: ["claude:trabajo", "claude:casa"] });
  assert.match(me.text(), /Ya tienes una cuenta Trabajo/); assert.match(me.text(), /Sólo letras sin acentos/);
  assert.match(me.text(), /Lo dejamos aquí; claude:trabajo y claude:casa se quedan conectadas/);
  assert.match(await readFile(accountEnvironmentPath("claude:trabajo", env), "utf8"), /-uno-/);
  const failing = owner(env, ["1", "nueva", "3"]);
  failing.connect = null;
  const result = await guideAccounts({ ui: failing.ui, env, connect: async () => { throw new Error("ACCOUNT-CANCELLED: Claude no terminó"); } });
  assert.equal(result.status, "unchanged"); assert.match(failing.text(), /Claude no terminó/);
});

test("con Codex se ofrece también, y sin ninguna de las dos lo dice", async (t) => {
  const env = await machine(t, ["claude", "codex"], { FAKE_CLI_LOGGED_OUT: "1" });
  const asked = [];
  const me = owner(env, ["2", "", "3"]);
  await guideAccounts({ ui: me.ui, env, connect: async (options) => { asked.push([options.provider, options.name]); return { account: "codex:personal" }; } });
  assert.deepEqual(asked, [["codex", "personal"]]);
  assert.match(me.text(), /1\. Conectar una cuenta de Claude, por un año/); assert.doesNotMatch(me.text(), /Dar un año/);
  await assert.rejects(guideAccounts({ ui: me.ui, env: { ...env, PATH: "", Path: "" } }), /ACCOUNT-CLI-MISSING/);
});

test("saltarla se recuerda en la máquina: una semana, un mes o nunca; y sin nadie delante no se propone", async (t) => {
  const env = await machine(t);
  const at = (days) => new Date(NOW.getTime() + days * DAY);
  const offer = async (answers, now) => { const me = owner(env, answers); const guided = []; const connected = await offerGuide({ ui: me.ui, env, now, guide: async () => { guided.push(1); return { connected: ["claude:x"] }; } }); return { asked: me.asked.length, guided: guided.length, connected, text: me.text() }; };
  assert.deepEqual(await offer(["1"], NOW), { asked: 1, guided: 1, connected: ["claude:x"], text: (await offer(["1"], NOW)).text });
  assert.equal((await offer([], NOW)).asked, 1, "dejarlo con Ctrl+C no es una respuesta");
  // Intro es dentro de una semana.
  assert.match((await offer([""], NOW)).text, /Cuando quieras hacerlo: nilo account:connect/);
  assert.deepEqual([(await offer(["1"], at(6))).asked, (await offer(["3"], at(7))).asked], [0, 1]);
  assert.deepEqual([(await offer(["1"], at(36))).asked, (await offer(["4"], at(37))).asked, (await offer(["1"], at(4000))).asked], [0, 1, 0]);
  // La orden dice lo mismo, y `account:connect` sigue sirviendo.
  assert.deepEqual(await answerAccountOffer({ later: "3", env, now: NOW }), { status: "later", about: "connect", until: at(3).toISOString() });
  assert.deepEqual([await offerDue("connect", { env, now: at(2) }), await offerDue("connect", { env, now: at(3) })], [false, true]);
  for (const bad of [{}, { later: "" }, { later: "0" }, { later: "x" }, { later: "2", decline: true }]) await assert.rejects(answerAccountOffer({ ...bad, env }), /ACCOUNT-OFFER-ANSWER/);
  for (const mark of ["NILO_UNATTENDED", "NILO_EXTERNAL_RUN"]) assert.equal(await offerDue("connect", { env: { ...env, [mark]: "x" }, now: at(3) }), false);
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(accountEnvironmentPath("claude:otra", env), `CLAUDE_CODE_OAUTH_TOKEN=${token("otra")}\n`);
  assert.equal(await offerDue("connect", { env, now: at(3) }), false, "con una conectada ya sabe que existe");
});

/** CU5 (1.7.4): quien tiene cuentas sin aprovechar lo oye una vez, con la orden exacta; un «no» vale hasta que lo pida. */
const store = async (env, ...names) => { await mkdir(machinePaths(env).accounts, { recursive: true }); for (const name of names) await writeFile(accountEnvironmentPath(`claude:${name}`, env), `CLAUDE_CODE_OAUTH_TOKEN=${token(name)}\n`); };

test("al conectar la segunda cuenta pregunta si se reparten, y si la iniciada es una de ellas cuenta una vez", async (t) => {
  const env = await machine(t);
  await store(env, "uno");
  // Conecta otra, «nada más», la iniciada es la primera y sí se reparten.
  const me = owner(env, ["1", "dos", "3", "2", "1"], [token("dos")]);
  assert.deepEqual((await me.guide()).connected, ["claude:dos"]);
  assert.match(me.text(), /iniciada \(Ana\.Ruiz@example\.invalid\), ¿es alguna de las que has conectado\?/);
  assert.match(me.text(), /Tienes 2 cuentas: claude:dos y claude:uno\..*Anthropic prohíbe eludir/);
  assert.deepEqual((await readRegistry(env)).share.accounts, ["claude:dos", "claude:uno"]);
  assert.equal(canonicalAccount(await readRegistry(env), "claude:default"), "claude:uno");
  assert.deepEqual([await pendingOffer(env), await accountProposal({ env, now: NOW })], [null, null], "con el reparto activo, nada");
  const again = owner(env, []); assert.deepEqual(await offerGuide({ ui: again.ui, env, now: NOW }), []); assert.equal(again.asked.length, 0);
});

test("al actualizar con varias sin repartir lo pregunta, y contestar que no lo apaga también en la sesión", async (t) => {
  const env = await machine(t, ["claude"], { FAKE_CLI_LOGGED_OUT: "1" });
  await store(env, "uno", "dos");
  const later = owner(env, ["2"]); await offerGuide({ ui: later.ui, env, now: NOW });
  assert.equal(await accountProposal({ env, now: NOW }), null, "pidió que se le preguntara en una semana");
  const no = owner(env, ["4"]); await offerGuide({ ui: no.ui, env, now: new Date(NOW.getTime() + 8 * DAY) });
  assert.equal(no.asked.length, 1);
  assert.equal(await accountProposal({ env, now: new Date(NOW.getTime() + 400 * DAY) }), null);
  assert.equal((await readRegistry(env))?.share, undefined);
});

test("la sesión lo propone una vez en cada caso, en tres líneas como mucho y con la orden exacta", async (t) => {
  const env = await machine(t);
  const say = (more = {}) => accountProposal({ env, now: NOW, ...more });
  // Desde un chat no se puede contestar ni queda anotado que se dijo: ahí no se propone, y no gasta la vez.
  for (const exhausted of [false, true]) assert.equal(await accountProposal({ env: { ...env, NILO_CHAT: "chat-1" }, now: NOW, exhausted }), null);
  assert.equal(await say({ env: { ...env, NILO_UNATTENDED: "x" } }), null);
  const first = await say();
  assert.match(first, /nilo account:connect\./); assert.match(first, /nilo account:offer --decline; .*nilo account:offer --later 30/);
  assert.equal(await say(), null);
  // Quedarse sin cupo con una sola es otro caso, y también se dice una vez.
  assert.match(await say({ exhausted: true }), /puede seguir sin esperar.*nilo account:connect/); assert.equal(await say({ exhausted: true }), null);
  // Que la sesión lo dijera no es una respuesta: la terminal lo sigue preguntando.
  assert.equal(await offerDue("connect", { env, now: NOW }), true);
  await answerAccountOffer({ later: 5, env, now: NOW });
  assert.equal(await say(), null); assert.match(await say({ now: new Date(NOW.getTime() + 5 * DAY) }), /account:connect/);
  await store(env, "uno");
  const share = await say();
  assert.match(share, /claude:uno, y Nilo puede repartir.*nilo account:share --all/); assert.equal(await say(), null);
  for (const text of [first, share]) assert.ok(text.split("\n").length <= 3, text);
  assert.equal(await pendingOffer({ ...env, NILO_ACCOUNT_CLAUDE: "uno" }), null, "la única que hay es la de esta terminal");
});

test("con el cupo agotado y un «no» de antes, la sesión no insiste", async (t) => {
  const env = await machine(t);
  await answerAccountOffer({ decline: true, env, now: NOW });
  assert.equal(await accountProposal({ env, now: NOW, exhausted: true }), null);
});
