import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { createMcpServer, handleMcpMessage } from "#agents/mcp-server";
import { sessionContextPath } from "#agents/session-context";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Herramientas nuevas del MCP (M3, 6.0.0): `symbol`, `read`, `changes`,
 * `write_check` y `context`, todas de sólo lectura. Leer un fichero entero para
 * ver una función, o preguntar por shell qué cambió, gastaba el contexto que el
 * relevo mide.
 */

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const UNIT = "UNIT-HERRAMIENTAS";
const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Ajustar el calculo de precios",
  objective: { outcome: "El calculo de precios aplica el descuento", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Un precio"], outputs: ["Un precio con descuento"], invariants: ["Firma publica estable"], edge_cases: ["Precio cero"] },
  implementation_guidance: { required: ["Reutilizar el helper"], forbidden: ["Anadir dependencias"], references: ["src/precios.mjs"] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --version" },
});

const PRICES = ["export function calcularPrecioFinal(base) {", ...Array.from({ length: 30 }, (_, index) => `  const paso${index} = base + ${index};`),
  "  return base;", "}", "export const IVA = 21;", ""].join("\n");

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-mcp-tools-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Herramientas" }));
  await writeFile(join(created, "src", "precios.mjs"), PRICES, "utf8");
  const root = await resolveProject(created);
  const server = createMcpServer(root);
  let id = 0;
  const call = async (tool, args) => (await handleMcpMessage(server, { jsonrpc: "2.0", id: ++id, method: "tools/call",
    params: { name: tool, arguments: args } })).result;
  return { root, parent, call, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("symbol devuelve el cuerpo de una definición con sus líneas y sin pasar de su tope", async (t) => {
  const data = await fixture("symbol"); t.after(data.cleanup);
  const whole = await data.call("symbol", { symbol: "calcularPrecioFinal" });
  const [definition] = whole.structuredContent.definitions;
  assert.equal(definition.lines, "1-33");
  assert.equal(definition.code.split("\n").length, 33);
  assert.match(whole.content[0].text, /^src\/precios\.mjs:1-33  function calcularPrecioFinal\n1\texport function calcularPrecioFinal/);
  assert.doesNotMatch(definition.code, /IVA/, "sólo la definición, no el fichero");

  const capped = await data.call("symbol", { symbol: "calcularPrecioFinal", max_lines: 5 });
  assert.equal(capped.structuredContent.definitions[0].code.split("\n").length, 5);
  assert.deepEqual(capped.structuredContent.definitions[0].truncated, { shown: 5, total: 33 });
  assert.match((await data.call("symbol", { symbol: "noExiste" })).content[0].text, /INDEX-SYMBOL-UNKNOWN/);
});

test("read devuelve un rango acotado y rechaza lo sensible, lo del arnés y lo de fuera del proyecto", async (t) => {
  const data = await fixture("read"); t.after(data.cleanup);
  const range = await data.call("read", { path: "src/precios.mjs", from: 32, to: 34 });
  assert.equal(range.structuredContent.code, "  return base;\n}\nexport const IVA = 21;");
  assert.match(range.content[0].text, /^src\/precios\.mjs:32-34 de 35\n32\t  return base;/);

  await writeFile(join(data.root, ".env"), "API_KEY=abc\n", "utf8");
  await writeFile(join(data.root, "src", "claves.mjs"), "export const token = \"-----BEGIN RSA PRIVATE KEY-----\\nMIIE\";\n", "utf8");
  for (const [path, reason] of [[".env", /INDEX-PATH-EXCLUDED|INDEX-PATH-UNKNOWN/], ["../fuera.mjs", /INDEX-PATH-INVALID/],
    [".Nilo/config.json", /INDEX-PATH-EXCLUDED/], ["src/claves.mjs", /INDEX-PATH-EXCLUDED: src\/claves\.mjs no se indexa \(sensitive-content\)/]]) {
    const refused = await data.call("read", { path });
    assert.equal(refused.isError, true, `${path} no puede leerse`);
    assert.match(refused.content[0].text, reason);
  }
});

test("changes coincide con el alcance del candidato y write_check con next --write-path", async (t) => {
  const data = await fixture("changes"); t.after(data.cleanup);
  const git = (...args) => execFileSync("git", args, { cwd: data.root, stdio: ["ignore", "pipe", "pipe"] });
  await addAuthorizedWorkItem({ project: data.root, id: UNIT, goal: "Unit para ver los cambios del candidato", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La suite termina en verde"], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" });
  git("init"); git("config", "user.email", "t@e.invalid"); git("config", "user.name", "T"); git("add", "."); git("commit", "-m", "base");

  const nilo = (...args) => execFileSync(process.execPath, [CLI, ...args, "--project", data.root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  nilo("session:start", "--provider", "claude", "--session-id", "S-TOOLS", "--supports-subagents", "--work-item-id", UNIT);
  const delegation = JSON.parse(nilo("delegation:add", "--session-id", "S-TOOLS", "--id", UNIT, "--role", "developer", "--agent-id", "dev-tools",
    "--objective", "Implementar el descuento de la unit", "--skill-decision", "none", "--skill-reason", "La unit no necesita capacidades adicionales"));
  const claim = await claimWorkItem({ project: data.root, id: UNIT, owner: "dev-tools", role: "developer", ttlSeconds: 900 });
  await startCodeRun({ project: data.root, workItemId: UNIT });
  await writeFile(join(data.root, "src", "descuento.mjs"), "export const descuento = 0.1;\n", "utf8");
  await recordDeveloperRound({ project: data.root, id: UNIT, agentId: "dev-tools", claimId: claim.claim_id, delegationId: delegation.delegation_id,
    response: { summary: "Implementado el descuento en src/descuento.mjs", files_changed: ["src/descuento.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  // Algo sin entregar dentro y fuera del write_set.
  await writeFile(join(data.root, "src", "pendiente.mjs"), "export const pendiente = true;\n", "utf8");
  await writeFile(join(data.root, "NOTAS.md"), "fuera\n", "utf8");

  const changes = await data.call("changes", { id: UNIT });
  assert.deepEqual(changes.structuredContent.candidate, [{ path: "src/descuento.mjs", in_scope: true }]);
  assert.deepEqual(changes.structuredContent.undelivered, [{ path: "NOTAS.md", in_scope: false }, { path: "src/pendiente.mjs", in_scope: true }]);
  assert.match(changes.content[0].text, /candidato:\n  src\/descuento\.mjs\n/);
  assert.match(changes.content[0].text, /NOTAS\.md  FUERA del write_set/);

  for (const path of ["src/nuevo.mjs", "docs/fuera.md", ".Nilo/OWNER.md"]) {
    const check = await data.call("write_check", { path });
    const cli = JSON.parse(nilo("next", "--write-path", path, "--full")).write;
    assert.deepEqual(check.structuredContent, cli, `${path}: el MCP y la CLI dan el mismo veredicto`);
  }
});

test("context mide la sesión del servidor o, sin ella, la última que pintó la statusline", async (t) => {
  const data = await fixture("context"); t.after(data.cleanup);
  const own = process.env.CLAUDE_CODE_SESSION_ID;
  t.after(() => { if (own === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = own; });
  process.env.CLAUDE_CODE_SESSION_ID = "sesion-servidor";
  assert.equal((await data.call("context", {})).structuredContent.measured, false);

  const record = async (session, pct, at) => {
    await mkdir(join(data.root, ".Nilo", "runtime", "context"), { recursive: true });
    await writeFile(sessionContextPath(data.root, session), JSON.stringify({ window: 1_000_000, tokens: pct * 10_000, pct, model: "m", at }), "utf8");
  };
  // Tras un /clear el servidor sigue con el id viejo: vale la última statusline.
  await record("sesion-vieja", 50, "2026-01-01T00:00:00.000Z");
  await record("sesion-nueva", 12, new Date().toISOString());
  const latest = (await data.call("context", {})).structuredContent;
  assert.deepEqual([latest.session_id, latest.session_source, latest.used_pct, latest.action], ["sesion-nueva", "latest-statusline", 12, "CONTINUE"]);

  await record("sesion-servidor", 31, new Date().toISOString());
  const mine = await data.call("context", {});
  assert.deepEqual([mine.structuredContent.session_source, mine.structuredContent.action], ["env", "HAND-OFF-NOW"]);
  assert.match(mine.content[0].text, /^contexto 31 % de 1000000 tokens \(statusline\) · HAND-OFF-NOW/);
  assert.equal((await data.call("context", { session_id: "sesion-vieja" })).structuredContent.used_pct, 50);
});
