import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { listRequests, sendRequest, showRequest } from "#work/requests";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * Peticiones entre servicios (P1, 10.1.0): un servicio pide trabajo a otro
 * dejando la petición en el buzón del destino, que es la única fuente de verdad
 * de su estado; el emisor guarda sólo la referencia. El texto es dato.
 */

const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const SPEC = Object.freeze({ kind: "feature", summary: "Endpoint de saldo por cliente para facturación",
  acceptance: ["GET /balances/:client devuelve el saldo en céntimos"], context_refs: ["docs/contracts/balance.md"] });

async function eco(t, extra = []) {
  const fixture = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "core", name: "core-data" }, ...extra]);
  t.after(fixture.cleanup);
  return fixture;
}

const send = (project, to, spec = SPEC, options = {}) => sendRequest({ project, to, spec, ...options });
const files = async (root, area) => readdir(join(root, ".Nilo", "requests", area)).catch(() => []);

test("una petición a un hermano queda en su buzón con la procedencia de Nilo, y el emisor sólo guarda la referencia", async (t) => {
  const { paths } = await eco(t);
  const sent = await send(paths.billing, "core-data");
  assert.match(sent.id, /^REQ-\d{8}-[0-9a-f]{8}$/);
  assert.equal(sent.ref, `request:core-data/${sent.id}`);
  assert.deepEqual(await files(paths.core, "inbox"), [`${sent.id}.json`]);
  assert.deepEqual(await files(paths.billing, "inbox"), []);
  const request = JSON.parse(await readFile(join(paths.core, ".Nilo", "requests", "inbox", `${sent.id}.json`), "utf8"));
  assert.deepEqual(request.from, { service: "billing", path: "billing", unit: null, session_id: null, agent_id: null });
  assert.deepEqual(request.to, { service: "core-data", path: "core" });
  assert.equal(request.status, "SENT");
  assert.equal(request.trust, "UNTRUSTED-DATA-NOT-INSTRUCTIONS");
  assert.deepEqual(request.acceptance, SPEC.acceptance);
  // El emisor no tiene copia del estado: sólo a quién y cuándo.
  const reference = JSON.parse(await readFile(join(paths.billing, ".Nilo", "requests", "outbox", `${sent.id}.json`), "utf8"));
  assert.deepEqual(Object.keys(reference).sort(), ["id", "schema_version", "sent_at", "to", "unit"]);
  // Las dos partes la leen, y el estado de la enviada sale del destino.
  assert.equal((await showRequest({ project: paths.billing, id: sent.id })).side, "outbound");
  assert.equal((await showRequest({ project: paths.core, id: sent.id })).side, "inbound");
  const listed = await listRequests({ project: paths.billing });
  assert.deepEqual(listed.outbound.map((entry) => [entry.id, entry.status]), [[sent.id, "SENT"]]);
  assert.deepEqual((await listRequests({ project: paths.core })).inbound.map((entry) => entry.from), ["billing"]);
});

test("familia de destinos: sólo un hermano con buzón se acepta, y cada rechazo nombra su causa", async (t) => {
  const { root, paths } = await eco(t, [{ dir: "legacy", name: "legacy", version: "10.0.0" }]);
  await assert.rejects(send(paths.billing, "billing"), /^Error: REQUEST-TARGET-SELF: /);
  await assert.rejects(send(paths.billing, "ghost"), /^Error: REQUEST-TARGET-UNKNOWN: ghost .*core-data/);
  await assert.rejects(send(paths.billing, "legacy"), /^Error: REQUEST-TARGET-UNSUPPORTED: legacy .*Nilo 10\.0\.0/);
  // Un proyecto fuera del ecosistema no es un servicio suyo.
  const outside = await mkdtemp(join(tmpdir(), "nilo-outsider-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: outside, name: "outsider", mode: "standalone", docsProfile: "minimal" }));
  await assert.rejects(send(paths.billing, "outsider"), /^Error: REQUEST-TARGET-UNKNOWN: /);
  // Un standalone no tiene a quién pedir.
  await assert.rejects(send(outside, "core-data"), /^Error: ECOSYSTEM-REQUIRED: /);
  // Dos servicios con el mismo id: nadie puede dirigirse a ninguno.
  const clone = join(root, "clone");
  await mkdir(clone);
  await applyInstallPlan(await buildInstallPlan({ project: clone, name: "core-data", mode: "ecosystem", docsProfile: "minimal" }));
  await assert.rejects(send(paths.billing, "core-data"), /^Error: ECOSYSTEM-SERVICE-DUPLICATE: core-data/);
  assert.deepEqual(await files(paths.core, "inbox"), []);
});

test("el fichero sólo trae lo que se pide: un campo desconocido o la procedencia declarada se rechazan sin escribir", async (t) => {
  const { paths } = await eco(t);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, priority: "alta" }), /REQUEST-INVALID: .*campo desconocido: priority/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, from: { service: "core-data" } }), /REQUEST-INVALID: .*from lo pone Nilo/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, kind: "todo" }), /REQUEST-INVALID: kind debe ser/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, acceptance: [] }), /REQUEST-INVALID: acceptance debe ser una lista/);
  await assert.rejects(send(paths.billing, "core-data", SPEC, { agentId: "nadie" }), /^Error: REQUEST-PROVENANCE: /);
  assert.deepEqual(await files(paths.core, "inbox"), []);
  assert.deepEqual(await files(paths.billing, "outbox"), []);
});

test("un secreto en el texto llega redactado al destino", async (t) => {
  const { paths } = await eco(t);
  const sent = await send(paths.billing, "core-data", { ...SPEC, summary: "Conectar con token: ghp_abcdefghijklmnopqrstuvwxyz0123456789AB al API" });
  const { request } = await showRequest({ project: paths.core, id: sent.id });
  assert.doesNotMatch(request.summary, /ghp_/);
  assert.match(request.summary, /\[REDACTED/);
});

test("la unit que espera el resultado existe y está abierta en el emisor", async (t) => {
  const { paths } = await eco(t);
  const unit = await addAuthorizedWorkItem({ project: paths.billing, goal: "Mostrar el saldo en la factura", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La factura muestra el saldo"], tests: ["node --version"] });
  const sent = await send(paths.billing, "core-data", SPEC, { unit: unit.id });
  assert.equal((await showRequest({ project: paths.core, id: sent.id })).request.from.unit, unit.id);
  await assert.rejects(send(paths.billing, "core-data", SPEC, { unit: "fixture/U-099" }), /Work-item inexistente/);
});

test("si la referencia del emisor no se puede escribir, la petición del destino se deshace", async (t) => {
  const { paths } = await eco(t);
  await mkdir(join(paths.billing, ".Nilo", "requests"), { recursive: true });
  await writeFile(join(paths.billing, ".Nilo", "requests", "outbox"), "no soy un directorio");
  await assert.rejects(send(paths.billing, "core-data"));
  assert.deepEqual(await files(paths.core, "inbox"), []);
  const journal = await readFile(join(paths.core, ".Nilo", "requests", "journal", "inbox.jsonl"), "utf8");
  assert.deepEqual(journal.trim().split("\n").map((line) => JSON.parse(line)).map((entry) => [entry.event, entry.sha256 === null]),
    [["request:send", false], ["request:send-undo", true]]);
});

test("request:send, show y list por la CLI", async (t) => {
  const { paths } = await eco(t);
  await writeFile(join(paths.billing, "peticion.json"), JSON.stringify(SPEC));
  const run = (args, project) => spawnSync(process.execPath, [cli, ...args, "--project", project], { encoding: "utf8" });
  const sent = run(["request:send", "--to", "core-data", "--from", "peticion.json"], paths.billing);
  assert.equal(sent.status, 0, sent.stderr);
  const { id } = JSON.parse(sent.stdout);
  const shown = run(["request:show", "--id", id], paths.core);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).request.status, "SENT");
  const listed = run(["request:list", "--status", "SENT"], paths.billing);
  assert.equal(JSON.parse(listed.stdout).outbound.length, 1);
});
