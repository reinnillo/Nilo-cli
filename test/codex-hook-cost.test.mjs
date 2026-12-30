import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openOrchestratorSession } from "#agents/agents";
import { HANDLERS, hooksFor } from "#agents/hooks";
import { EXTERNAL_ENV, ROLE_AGENT_ENV } from "#agents/roles";
import { gateOutput } from "#agents/tool-policy";
import { acceptedFlags } from "#cli/usage";
import { claimWorkItem, listClaims } from "#work/claims";
import { UNIT, proyecto } from "./support/code-cycle.mjs";

/** HK3 (1.8.6): lo que Codex espera en cada orden. El filtro decide sin arrancar Nilo, y no puede dejar pasar nada que Nilo miraría. */

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-cost-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "proyecto");
  const transcript = join(parent, "rollout.jsonl");
  await writeFile(transcript, `${JSON.stringify({ type: "session_meta", payload: { id: "c-1", cli_version: "0.180.0", timestamp: new Date().toISOString() } })}\n`);
  const env = { ...process.env, NILO_HOME: join(parent, "nilo"), CODEX_HOME: join(parent, "codex") };
  for (const name of [EXTERNAL_ENV, ROLE_AGENT_ENV, "NILO_CHAT", "NILO_UNATTENDED"]) delete env[name];
  const input = (command, more = {}) => ({ hook_event_name: "PreToolUse", session_id: "c-1", tool_name: "Bash", tool_input: { command }, cwd: root, permission_mode: "bypassPermissions", transcript_path: transcript, ...more });
  return { parent, root, env, input };
}

const WATCHED = ["git commit -m x", "git -C . push origin main", "cd web && git commit -am y", "gh pr create", "x; gh release create v1", "git push --force", "npm publish", "NPM_TOKEN=x npm --prefix p publish", "bash -c 'npm publish'", "sudo ls", "systemctl restart x",
  "psql -h db.example.com -c 'drop table x'", "npx prisma migrate deploy", `rm -rf ${homedir().replaceAll("\\", "/")}/otro`, "rm -rf ../otro", "docker compose down -v", "cat .env.production", "cp ~/.ssh/id_ed25519 .", "terraform destroy",
  "nilo work:quick --goal x", "nilo session:purpose work", "nilo claim --id X", "nilo.cmd claim --id X", "node /x/bin/nilo.mjs claim --block a/B-1", "nilo next --session-id 01a2c875-x", "nilo delicate:run o123456789abcdef 'x'", "nilo upgrade --apply", "nilo uninstall --apply"];
const AGENT_ONLY = ["git add -A", "git reset --hard", "git stash", "git status", "node /x/nilo.mjs agents:integration --remove"];
const ORDINARY = ["echo hola", "npm test", "ls -la", "node --test", "npm run build && node dist/index.js", "rm notas.txt", "cat README.md", "Get-ChildItem -Recurse", "git status", "git diff HEAD~1", "rg vanilo src"];

const passes = (pattern, command) => new RegExp(pattern).test(command);

test("todo lo que Nilo niega, pregunta o completa pasa el filtro, en la sesión y en un agente", async (t) => {
  const { root, env, input } = await fixture(t);
  await openOrchestratorSession({ project: root, provider: "codex", sessionId: "c-1", env });
  const { match, matchAgent } = HANDLERS.codexTool;
  let judged = 0;
  for (const command of [...WATCHED, ...AGENT_ONLY, ...ORDINARY]) {
    for (const [pattern, more, extra] of [[match, {}, {}], [matchAgent, { agent_id: "ag-1" }, {}], [matchAgent, {}, { [EXTERNAL_ENV]: "ext-1", [ROLE_AGENT_ENV]: "dev-1" }]]) {
      const said = await gateOutput(root, input(command, more), { host: "codex", env: { ...env, ...extra }, accepts: acceptedFlags });
      if (said) { judged += 1; assert.ok(passes(pattern, command), `${command} ${JSON.stringify(more)}: ${JSON.stringify(said).slice(0, 200)}`); }
    }
  }
  assert.ok(judged > WATCHED.length, `la prueba juzga de verdad: ${judged}`);
  for (const command of WATCHED) assert.ok(passes(match, command) && passes(matchAgent, command), command);
  for (const command of AGENT_ONLY) assert.ok(passes(matchAgent, command), command);
  for (const command of ORDINARY) assert.equal(passes(match, command), false, `${command} no concierne a Nilo`);
});

test("una orden corriente no arranca Nilo; una que le concierne, un parche o una de git en un agente, sí", async (t) => {
  const { parent, root, env, input } = await fixture(t);
  const hook = join(root, ".Nilo", "hooks", HANDLERS.codexTool.file);
  const { cli } = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "agents", "integration.json"), "utf8"));
  const mark = join(parent, "arranco");
  const spy = join(parent, "espia.mjs");
  await writeFile(spy, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, ""); process.stdout.write("{}");`);
  await writeFile(hook, (await readFile(hook, "utf8")).replaceAll(cli, spy));
  const starts = async (given) => {
    await rm(mark, { force: true });
    assert.equal(spawnSync(process.execPath, [hook], { cwd: root, env, input: JSON.stringify(given) }).status, 0);
    return existsSync(mark);
  };
  assert.equal(await starts(input("echo hola")), false);
  assert.equal(await starts(input("git status")), false);
  assert.equal(await starts(input("git status", { agent_id: "ag-1" })), true);
  assert.equal(await starts(input("npm publish")), true);
  const patch = "*** Begin Patch\n*** Update File: a.txt\n*** End Patch";
  assert.equal(await starts(input(patch, { tool_name: "apply_patch" })), true);
  assert.equal(await starts(input(`apply_patch <<'EOF'\n${patch}\nEOF`)), true);
});

test("tras cada orden Codex espera un solo proceso de Nilo, que liga la reserva y entrega los demás avisos", async (t) => {
  const { root, env, input } = await fixture(t);
  for (const event of ["PreToolUse", "PostToolUse"]) assert.equal(hooksFor("codex").filter((entry) => entry.event === event).length, 1, event);
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-1", role: "developer" });
  const run = (given) => spawnSync(process.execPath, [join(root, ".Nilo", "hooks", HANDLERS.codexAfter.file)], { cwd: root, env, encoding: "utf8", input: JSON.stringify({ ...given, hook_event_name: "PostToolUse" }) });
  assert.equal(run(input(`nilo claim --id ${UNIT} --owner dev-1 --role developer`, { agent_id: "ag-1", tool_response: JSON.stringify(claim) })).status, 0);
  assert.equal((await listClaims(root))[0].agent_id, "ag-1");
  // Las dos cosas en la misma orden.
  const both = run(input("nilo claim --id X; git add a", { agent_id: "ag-1", tool_response: "{\"claim_id\": \"\u0000\"}\nfatal: Unable to create '.git/index.lock': Permission denied" }));
  assert.equal(both.status, 0);
  assert.match(both.stdout, /no puede preguntar|cannot ask/);
});
