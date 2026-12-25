import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { agentIntegrationStatus } from "#agents/hooks";
import { roleMatrixDoctor } from "#agents/agents";
import { relayPaths } from "#agents/relay-state";
import { handlerOf } from "./support/hook-entry.mjs";

/**
 * G1 (12.0.0): un proyecto 11.0.0 tiene la integración sin el límite de contexto
 * ni Codex, los prompts con el bloque del propietario de 11.x y quizá el
 * fichero de un vigilante del relevo. Tras `upgrade`: integración al día con los
 * hooks nuevos y `.codex/`, `roles:doctor` en verde y sin ficheros del vigilante.
 */

async function proyecto11(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-12-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Doce" }));
  const root = await resolveProject(created);
  // La integración que escribió 11.0.0: sin el gate de contexto ni nada de Codex.
  const localPath = join(root, ".claude", "settings.local.json");
  const local = JSON.parse(await readFile(localPath, "utf8"));
  local.hooks.PreToolUse = local.hooks.PreToolUse.filter((entry) => !/context-gate\.mjs/.test(handlerOf(entry.hooks[0])));
  delete local.env.NILO_PROVIDER;
  await writeFile(localPath, JSON.stringify(local, null, 2));
  await rm(join(root, ".codex"), { recursive: true, force: true });
  await rm(join(root, ".Nilo", "hooks", "context-gate.mjs"), { force: true });
  const recordPath = join(root, ".Nilo", "runtime", "agents", "integration.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  await writeFile(recordPath, JSON.stringify({ ...record, version: "11.0.0" }));
  // El prompt del orchestrator con su bloque del propietario de 11.x.
  const promptPath = join(root, ".Nilo", "prompts", "orchestrator.md");
  const prompt = await readFile(promptPath, "utf8");
  await writeFile(promptPath, prompt.replace(/ \(Claude Code: AskUserQuestion; Codex: request_user_input\)/, "")
    .replace(/ Lo demás que necesites de él[^.]*\./, ""));
  // Y el vigilante de un relevo de 11.x.
  await mkdir(relayPaths(root).directory, { recursive: true });
  const watch = join(relayPaths(root).directory, "watch-11111111-aaaa.json");
  await writeFile(watch, JSON.stringify({ session_id: "11111111-aaaa", deadline: new Date().toISOString(), pid: null }));
  return { root, watch };
}

test("upgrade de 11.0.0: reescribe la integración con el gate y Codex, reinstala los prompts y retira los ficheros del vigilante", async (t) => {
  const { root, watch } = await proyecto11(t);
  assert.notEqual((await agentIntegrationStatus(root)).status, "current");
  assert.equal((await roleMatrixDoctor(root)).ok, false, "el bloque viejo del propietario no pasa roles:doctor");

  const preview = await applyUpgrade({ project: root });
  assert.ok(preview.actions.some((entry) => entry.action === "delete" && /runtime\/relay\/watch-11111111-aaaa\.json$/.test(entry.path)));
  assert.equal(preview.agent_integration.action, "sync");

  await applyUpgrade({ project: root, apply: true });
  assert.equal((await agentIntegrationStatus(root)).status, "current");
  const local = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  // Desde 15.0.0 (C1) no hay gate de contexto que instalar.
  assert.equal(local.hooks.PreToolUse.some((entry) => /context-gate\.mjs/.test(handlerOf(entry.hooks[0]))), false);
  assert.equal(local.env.NILO_PROVIDER, "claude");
  const codex = JSON.parse(await readFile(join(root, ".codex", "hooks.json"), "utf8"));
  assert.ok(codex.hooks.Stop.some((entry) => /codex-autonomy-hook\.mjs/.test(handlerOf(entry.hooks[0]))));
  assert.match(await readFile(join(root, ".codex", "config.toml"), "utf8"), /default_mode_request_user_input = true/);
  assert.equal((await roleMatrixDoctor(root)).ok, true);
  assert.deepEqual((await readdir(relayPaths(root).directory)).filter((name) => name.startsWith("watch-")), []);
  await assert.rejects(readFile(watch, "utf8"), { code: "ENOENT" });

  // Un segundo upgrade no tiene nada que hacer.
  const again = await applyUpgrade({ project: root });
  assert.equal(again.agent_integration.action, "noop");
  assert.equal(again.actions.some((entry) => /watch-/.test(entry.path)), false);
});
