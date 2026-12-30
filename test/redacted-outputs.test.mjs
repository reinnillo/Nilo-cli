import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeExternalRun } from "#agents/external-agents";
import { externalRunDirectory } from "#agents/external-runs";
import { claimWorkItem } from "#work/claims";
import { sha256 } from "#core/json";
import { runUnitLocalOperation } from "#execution/execution";
import { redactSecrets } from "#execution/redact-secrets";
import { applyUpgrade } from "#install/migrations";
import { UNIT, proyecto } from "./support/code-cycle.mjs";

/** SE2 (1.8.5): lo que dice una orden se guarda en `.Nilo/runtime/` con las claves tapadas; quien la corrió la recibe tal cual. */

const LLAVE = ["sk", "ant", "a1B2c3D4e5F6g7H8i9J0k1L2"].join("-");
const CLAVES = [`password=hunter2-de-verdad`, LLAVE, "postgres://ana:q8Zr71Lm@db.interno/app", "-----BEGIN PRIVATE KEY-----\nMIIBszCCAVmgAwIBAgIUQ0\n-----END PRIVATE KEY-----"];
const DICHO = `falla la prueba\n${CLAVES.join("\n")}\nTypeError: precio is not a function\n`;
const SECRETO = /hunter2|a1B2c3D4|q8Zr71Lm|MIIBszCC/;

/** Los ficheros de `.Nilo/runtime/` que llevan alguna de las claves. */
const conClaves = (root) => readdirSync(join(root, ".Nilo", "runtime"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name)).filter((path) => SECRETO.test(readFileSync(path, "utf8")));

async function caso(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-redacted-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return proyecto(parent, "claves");
}

test("SE2: una llave suelta, una dirección con contraseña y una llave privada se tapan aunque no lleven nombre delante", () => {
  const clean = redactSecrets(DICHO);
  assert.doesNotMatch(clean, SECRETO);
  assert.match(clean, /TypeError: precio is not a function/);
  assert.equal(redactSecrets(clean), clean);
  assert.doesNotMatch(redactSecrets(JSON.stringify({ salida: DICHO })), SECRETO, "tampoco dentro de una línea de JSON, donde el salto va escrito");
  assert.doesNotMatch(redactSecrets(JSON.stringify({ salida: `hola\nBearer q8Zr71Lm\nAuthorization: Basic hunter2` })), SECRETO);
  assert.doesNotMatch(redactSecrets(`secret=${CLAVES[3]}`), SECRETO, "una llave privada con nombre delante se tapa entera");
});

test("SE2: una orden de verdad que pasa o falla no deja ninguna clave escrita, y quien la corrió recibe su salida entera", async (t) => {
  const root = await caso(t);
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  for (const code of [0, 3]) {
    await writeFile(join(root, "src", "dice.mjs"), `process.stdout.write(${JSON.stringify(DICHO)}); console.error(${JSON.stringify(DICHO)}); process.exitCode = ${code};\n`);
    const run = await runUnitLocalOperation({ project: root, workItemId: UNIT, command: `node src/dice.mjs --token=${LLAVE}`, claimId: claim.claim_id, owner: "dev-a" });
    assert.equal(run.result.exit_code, code);
    assert.equal(run.result.stdout, DICHO, "lo que se clasifica es lo que dijo");
    assert.match(run.whole, SECRETO);
    const saved = JSON.parse(await readFile(join(root, ".Nilo/runtime/execution/runs", `${run.run_id}.json`), "utf8"));
    assert.match(saved.result.stdout, /TypeError: precio is not a function/);
    assert.equal(saved.operation_sha256, sha256(run.operation), "la huella es la de lo que corrió");
    assert.equal(saved.operation.args[0], "src/dice.mjs");
  }
  assert.deepEqual(conClaves(root), []);
});

test("SE2: lo que dijo otro agente se guarda tapado, y su final se sigue leyendo de lo que dijo", async (t) => {
  const root = await caso(t);
  const runId = "ext-1-aa";
  await mkdir(join(externalRunDirectory(root, runId), "out"), { recursive: true });
  const run = { schema_version: "1.0.0", run_id: runId, session_id: "S", provider: "codex", account: "default", initiative_id: "fixture", work_item_id: UNIT, access: "read", confinement: "instructed",
    consent: { question_id: "Q-1" }, out: `.Nilo/runtime/external/${runId}/out`, status: "RUNNING", started_at: new Date().toISOString() };
  const events = [{ type: "thread.started", thread_id: "01a2" }, { type: "item.completed", item: { type: "command_execution", aggregated_output: DICHO } }, { type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 2 } }];
  const closed = await closeExternalRun(root, run, { code: 0, stdout: events.map((event) => JSON.stringify(event)).join("\n"), stderr: DICHO, timedOut: false, error: null }, { before: { stdout: DICHO, stderr: DICHO } });
  assert.equal(closed.provider_session, "01a2");
  assert.deepEqual(conClaves(root), []);
});

test("SE2: al actualizar, lo que ya estaba escrito queda tapado sin copiarse a ningún sitio, y lo demás no se toca", async (t) => {
  const root = await caso(t);
  const manifest = join(root, ".Nilo", "manifest.json");
  const installed = JSON.parse(await readFile(manifest, "utf8"));
  await writeFile(manifest, `${JSON.stringify({ ...installed, product: { ...installed.product, version: "1.8.4", release_line: "1" } }, null, 2)}\n`);
  const runtime = join(root, ".Nilo", "runtime");
  const guarda = async (path, value) => { await mkdir(join(runtime, path, ".."), { recursive: true }); await writeFile(join(runtime, path), typeof value === "string" ? value : JSON.stringify(value)); };
  await guarda("execution/runs/a.json", { run_id: "a", operation: { args: [CLAVES[0]] }, result: { stdout: DICHO } });
  await guarda("execution/runs/limpio.json", { run_id: "limpio", result: { stdout: "ok" } });
  await guarda("execution/runs/roto.json", "{");
  await guarda("unattended/un-1/stdout.log", DICHO);
  await guarda("external/ext-1/stderr-before-reminder.log", DICHO);
  await guarda("deploy.json", { pending: [], last: { at: "2026-12-01T00:00:00.000Z", passed: false, output: DICHO, reason: CLAVES[0] } });
  await guarda("block-audits/fixture/B-009.json", { schema_version: "2.2.0", entries: [{ kind: "deploy", output: DICHO }, { kind: "audit", verdict: "PASS" }], follow_ups: [] });
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true, JSON.stringify(applied.errors ?? applied));
  assert.equal(applied.redacted_outputs.files, 5);
  assert.deepEqual(conClaves(root), [], "tampoco en la copia para volver atrás");
  assert.equal(await readFile(join(runtime, "execution/runs/limpio.json"), "utf8"), '{"run_id":"limpio","result":{"stdout":"ok"}}');
  assert.match(await readFile(join(runtime, "unattended/un-1/stdout.log"), "utf8"), /TypeError: precio is not a function/);
  assert.equal((await applyUpgrade({ project: root })).redacted_outputs, undefined);
});
