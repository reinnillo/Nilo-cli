import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DELICATE_FILTER, delicateAction, delicatePrefixes } from "#governance/delicate-actions";
import { agentReach } from "#governance/agent-reach";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { syncAgentIntegration } from "#agents/hooks";
import { hostOutput, toolDecision } from "#agents/tool-policy";
import { PROJECT_GATE, answerHumanGate, listHumanGates } from "#work/human-gate";
import { chatPermissions } from "#chat/provider-lines";
import { UNATTENDED_DENY } from "#autonomy/unattended";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { EXTERNAL_ENV } from "#agents/roles";

// PX1 (1.8.0): hasta 1.7.5, con el propietario delante, `npm publish`, una migración o un borrado
// recursivo fuera del proyecto dependían de los permisos que tuviera puestos el usuario.
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-delicate-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, "README.md"), "# Proyecto\n");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Delicado" }));
  return root;
}
const orders = (command) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "S-1", tool_input: { command } });

const DELICATE = {
  publish: ["npm publish", "npm --prefix paquete publish --access public", "cd paquete && npm publish", "gh release create v1", "bash -c 'npm publish'", "echo $(npm publish)", "docker push yo/app"],
  data: ["npx prisma migrate deploy", "DATABASE_URL=postgres://u:p@db.example.com/app npx prisma migrate deploy", "psql -h db.example.com -c 'drop table clientes'", "RAILS_ENV=production rails db:migrate", "python manage.py migrate"],
  infrastructure: ["sudo apt install x", "ufw allow 22", "systemctl restart nginx", "certbot renew", "terraform destroy"],
  delete: [`rm -rf ${join(homedir(), "otro").replaceAll("\\", "/")}`, "rm -rf ../otro", "rm -r .", "rm -rf backups", "docker compose down -v", "git push --force", "git push -f origin main", "git push origin :rama", "gh repo delete yo/app"],
  secrets: ["cat .env.production", "grep CLAVE config/server.pem", "cp ~/.ssh/id_ed25519 ."],
};
const ORDINARY = ["git status", "git push origin main", "git push -u origin main", "npm test", "npm run publish-docs", "rm -rf dist node_modules", "rm -rf ./build", "rm notas.txt", "npm publish --dry-run", "gh pr create", "gh pr view 3",
  "cat .env", "cat .env.example", "echo 'npm publish'", "git commit -m 'npm publish; rm -rf /'", "DATABASE_URL=postgres://u:p@localhost/app npx prisma migrate deploy", "DATABASE_URL=postgres://u:p@db/app npx prisma migrate deploy",
  "rails db:migrate", "psql -h localhost -c 'drop table x'", "docker compose down", "systemctl status nginx", "npm run build && node dist/index.js", "find . -name '*.tmp' -delete", "# rm -rf /", "rm -rf /tmp/nilo-x/y"];

test("cada clase se reconoce en la forma en que se escribe, y el trabajo de todos los días no", async (t) => {
  // El proyecto no está en la carpeta temporal: allí borrar no es delicado.
  const root = join(homedir(), "proyecto-que-no-existe");
  const filter = new RegExp(DELICATE_FILTER);
  for (const [kind, commands] of Object.entries(DELICATE)) {
    for (const command of commands) {
      assert.equal(delicateAction(command, { root })?.class, kind, command);
      assert.match(command, filter, "el hook tiene que arrancar Nilo para juzgarla");
    }
  }
  for (const command of ORDINARY) assert.equal(delicateAction(command, { root }), null, command);
  for (const prefix of delicatePrefixes()) assert.match(prefix, filter);
  // La base del proyecto la dice su .env: local no pregunta, y una de fuera sí.
  const app = await mkdtemp(join(tmpdir(), "nilo-delicate-env-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await writeFile(join(app, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\n");
  assert.equal(delicateAction("npx prisma migrate deploy", { root: app }), null);
  await writeFile(join(app, ".env"), "DATABASE_URL=postgres://u:p@db.example.com:5432/app\n");
  assert.equal(delicateAction("npx prisma migrate deploy", { root: app })?.class, "data");
});

test("en Claude, con el propietario delante, se pregunta por el hook de verdad; un secreto se niega y lo corriente ni arranca Nilo", async (t) => {
  const root = await project(t);
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(join(root, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Bash(mi-orden:*)"] } }));
  await syncAgentIntegration({ project: root, apply: true });
  const env = { ...process.env }; for (const name of [EXTERNAL_ENV, UNATTENDED_ENV, "NILO_CHAT"]) delete env[name];
  const hook = (command) => { const run = spawnSync(process.execPath, [join(root, ".Nilo", "hooks", "claude-git-guard.mjs")], { cwd: root, encoding: "utf8", env, input: JSON.stringify(orders(command)) }); assert.equal(run.status, 0, run.stderr); return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput : null; };
  const asked = hook("npm publish --access public");
  assert.equal(asked.permissionDecision, "ask");
  assert.match(asked.permissionDecisionReason, /publica o envía algo en tu nombre.*npm publish --access public/);
  assert.equal(hook("cat .env.production").permissionDecision, "deny");
  assert.equal(hook("rm -rf dist"), null);
  const own = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8")).permissions;
  const { deny } = own;
  assert.ok(own.deny.includes("Bash(mi-orden:*)"), "las reglas del usuario se conservan");
  assert.ok(deny.includes("Read(**/.env.production)") && !deny.includes("Read(**/.env)"));
});

test("en Codex y en el chat se niega con la orden exacta; el sí del propietario vale una vez y sólo para ella", async (t) => {
  const root = await project(t);
  const decide = (command, env = {}, host = "codex") => toolDecision(root, orders(command), { env, host });
  const first = await decide("NPM_TOKEN=x npm publish");
  assert.equal(first.decision, "deny");
  assert.equal(hostOutput("codex", first).hookSpecificOutput.permissionDecision, "deny");
  const [{ questions }] = (await listHumanGates({ project: root, initiative: PROJECT_GATE })).initiatives;
  assert.equal(questions.length, 1);
  assert.match(questions[0].question, /npm publish.*una sola vez\?$/);
  assert.match(first.reason, new RegExp(questions[0].id));
  await decide("NPM_TOKEN=x npm publish");
  assert.equal((await listHumanGates({ project: root, initiative: PROJECT_GATE })).pending, 1, "repetirla no pregunta dos veces");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: questions[0].id, choice: "Autorizar" });
  assert.equal((await decide("npm publish --tag otra")).decision, "deny", "el permiso de una orden no sirve para otra parecida");
  assert.equal((await decide("NPM_TOKEN=x npm publish")).decision, "allow");
  assert.equal((await decide("NPM_TOKEN=x npm publish")).decision, "deny", "vale una vez");
  assert.equal((await decide("gh release create v1", { NILO_CHAT: "c-1" }, "claude")).decision, "deny", "en un turno de chat no hay ventana donde preguntar");
});

test("el run de un rol y lo desatendido no preguntan: se niega con lo que hay que hacer", async (t) => {
  const root = await project(t);
  const role = await toolDecision(root, orders("npm publish"), { env: { [EXTERNAL_ENV]: "RUN-1" }, host: "claude" });
  assert.deepEqual([role.decision, /no lo decide el run de un rol/.test(role.reason)], ["deny", true]);
  const alone = await toolDecision(root, orders("npm publish"), { env: { [UNATTENDED_ENV]: "una-x" }, host: "claude" });
  assert.deepEqual([alone.decision, /no hay nadie delante/.test(alone.reason)], ["deny", true]);
  assert.equal((await listHumanGates({ project: root })).pending, 0);
  // Las listas de texto salen del mismo catálogo.
  for (const order of ["npm publish", "gh release create", "npx prisma db push", "sudo"]) assert.ok(UNATTENDED_DENY.includes(`Bash(${order}:*)`), order);
  assert.equal(new Set(UNATTENDED_DENY).size, UNATTENDED_DENY.length);
  for (const walled of [true, false]) assert.ok(chatPermissions(walled).deny.includes("Read(**/id_ed25519)"));
});

test("doctor nombra lo que alcanza la cuenta y cómo quitarlo, sin enseñar ningún valor", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "nilo-reach-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = () => ({ code: 1 });
  const at = (env = {}) => agentReach(home, { env, home, run, platform: "linux" });
  assert.equal(at().some(({ what }) => /npm|GitHub|llaves|claves/.test(what)), false);
  await mkdir(join(home, ".ssh")); await mkdir(join(home, ".config", "gh"), { recursive: true });
  await writeFile(join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_SECRETO\n");
  await writeFile(join(home, ".config", "gh", "hosts.yml"), "github.com:\n  oauth_token: gho_SECRETO\n");
  await writeFile(join(home, ".ssh", "id_ed25519"), "SECRETO");
  await writeFile(join(home, ".env.production"), "CLAVE=SECRETO");
  const found = at();
  for (const what of [/npm/, /GitHub/, /llaves/, /claves de producción/]) assert.ok(found.some((entry) => what.test(entry.what) && entry.remedy), String(what));
  assert.doesNotMatch(JSON.stringify(found), /SECRETO/);
  assert.ok(agentReach(home, { env: {}, home, platform: "linux", run: () => ({ code: 0 }) }).some(({ what }) => /administrar/.test(what)));
});
