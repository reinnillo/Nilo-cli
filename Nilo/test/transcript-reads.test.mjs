import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { harnessPaths } from "#core/paths";
import { recordSessionUsage } from "#runtime/session-usage";
import { recordSubagentMetrics, summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { readsSummary, summarizeReads, transcriptReads } from "#runtime/transcript-reads";
import { usageLedgerPath } from "#runtime/usage-ledger";
import { CASE, ROOT, claudeTranscript, edit, read, shell } from "./support/reads-case.mjs";
import { proyecto } from "./support/code-cycle.mjs";

/** X0 (1.8.0): qué ficheros relee cada agente, contado de su transcript. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-reads-${process.pid}`);
const readsOf = (steps, options) => readsSummary(transcriptReads(claudeTranscript("Trabaja", steps, options).split("\n"), { provider: "claude", root: ROOT }));
const file = (summary, path) => summary.files.find((entry) => entry.path === path);

test("releer es volver a pedir líneas ya leídas: cuenta el solape, y no lo leído tras un cambio", () => {
  const reads = readsOf([[read("a.mjs", 1, 100)], [read("a.mjs", 101, 200)], [read("a.mjs", 51, 150)], [read("b.mjs", 1, 10)], [read("b.mjs", 6, 15)], [edit("a.mjs")], [read("a.mjs", 1, 100)]]);
  const a = file(reads, "a.mjs");
  assert.deepEqual([a.calls, a.rereads], [4, 1], "la segunda página no es releer, y tras cambiarlo tampoco");
  assert.equal(a.reread_bytes, Buffer.byteLength(read("a.mjs", 51, 150).output));
  assert.deepEqual(a.lines, [[1, 100]], "desde el cambio sólo se sabe lo leído después");
  const b = file(reads, "b.mjs");
  assert.equal(b.reread_bytes, Math.round(b.bytes / 4), "la mitad de una de las dos lecturas");
  assert.deepEqual([reads.calls, reads.rereads, reads.commands], [6, 2, 0]);
});

test("las órdenes que sólo enseñan un fichero son lecturas; lo que no se sabe leer se cuenta aparte", () => {
  const body = read("a.mjs", 1, 20).output;
  const one = (command) => readsOf([[shell(command, body)]]);
  for (const command of ["cat a.mjs", "cat a.mjs | head -20", "head -n 20 'a.mjs'", "cd sub && nl ../a.mjs", "Get-Content -Path a.mjs -TotalCount 20", "type a.mjs"]) assert.deepEqual([one(command).calls, file(one(command), "a.mjs")?.lines, one(command).commands], [1, [[1, 20]], 0], command);
  assert.deepEqual(file(one("sed -n '40,59p' a.mjs"), "a.mjs").lines, [[40, 59]]);
  assert.deepEqual(file(one("tail -n 20 a.mjs"), "a.mjs").lines, [], "no se sabe en qué línea empieza");
  for (const command of ["cat a.mjs; ls", "cat a.mjs | grep x", "cat a.mjs b.mjs"]) { const seen = one(command); assert.ok(seen.unsized >= 1 && seen.files.every((entry) => entry.bytes === 0), command); }
  for (const command of ["npm test", "cat $F", "cat *.mjs", "echo x > a.mjs", "cat <<'E' > a.mjs\nx\nE", "sed -i 's/a/b/' a.mjs"]) assert.deepEqual([one(command).calls, one(command).commands], [0, 1], command);
});

test("lo de fuera del proyecto cuenta sin nombrarse, y una lectura fallida no cuenta", () => {
  const reads = readsOf([[read(join(ROOT, "..", "privado", "claves.txt"), 1, 5)], [{ ...read("no.mjs"), failed: true }], [read(join(ROOT, "src", "a.mjs"), 1, 5)]]);
  assert.deepEqual([reads.calls, reads.outside, reads.files.map((entry) => entry.path)], [2, 1, ["src/a.mjs"]]);
  assert.doesNotMatch(JSON.stringify(reads), /privado|claves/);
});

test("Codex: sus órdenes y sus parches se leen igual", () => {
  const item = (payload, second) => JSON.stringify({ timestamp: `2026-01-01T10:00:${String(second).padStart(2, "0")}.000Z`, type: "response_item", payload });
  const call = (id, command, second) => [item({ type: "function_call", call_id: id, name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", command], workdir: ROOT }) }, second), item({ type: "function_call_output", call_id: id, output: read("a.mjs", 1, 20).output }, second + 1)];
  const patch = [item({ type: "custom_tool_call", call_id: "p", name: "apply_patch", input: "*** Begin Patch\n*** Update File: a.mjs\n@@\n*** End Patch" }, 20), item({ type: "custom_tool_call_output", call_id: "p", output: "ok" }, 21)];
  const lines = [JSON.stringify({ type: "session_meta", payload: { cwd: ROOT } }), ...call("1", "cat a.mjs", 1), ...call("2", "cat a.mjs", 5), ...patch, ...call("3", "cat a.mjs", 30)];
  const reads = readsSummary(transcriptReads(lines, { provider: "codex", root: ROOT }));
  assert.deepEqual([reads.calls, reads.rereads, reads.duration_ms, reads.tokens], [3, 1, 3000, 0]);
});

test("leer el transcript por trozos da lo mismo que entero", () => {
  const lines = claudeTranscript("Trabaja", CASE[1].steps).split("\n");
  let state = null;
  for (let index = 0; index < lines.length; index += 3) state = JSON.parse(JSON.stringify(transcriptReads(lines.slice(index, index + 3), { provider: "claude", root: ROOT, state })));
  assert.deepEqual(readsSummary(state), readsSummary(transcriptReads(lines, { provider: "claude", root: ROOT })));
});

/** La línea base: si cambia cómo reciben los agentes su contexto, estos números cambian y se comparan. */
test("la línea base del caso es repetible y es la de docs/reads-baseline.md", async () => {
  const measure = () => summarizeReads(CASE.map(({ steps, minute, ...entry }) => ({ ...entry, started_at: new Date(Date.parse("2026-01-01T10:00:00.000Z") + minute * 60_000).toISOString(), reads: readsOf(steps, { minute }) })));
  const base = measure();
  assert.deepEqual(measure(), base);
  const row = (name, value) => `| ${name} | ${value.calls} | ${value.bytes} | ${value.reread_percent} % | ${value.known_percent} % | ${value.known_files_percent} % | ${value.tokens_per_kb} | ${value.duration_ms} |`;
  const table = [row("Total", base), ...Object.entries(base.by_role).map(([role, value]) => row(role, value))].join("\n");
  const written = (await readFile(fileURLToPath(new URL("../docs/reads-baseline.md", import.meta.url)), "utf8")).replaceAll("\r\n", "\n");
  assert.ok(written.includes(table), `docs/reads-baseline.md no trae la medida actual:\n${table}`);
  assert.equal(base.tokens_per_kb, 256, "cuatro bytes por token, los que fija el caso");
});

test("cada agente y cada sesión dejan sus totales en el registro y su detalle aparte, y metrics:subagents los junta", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-reads-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, "lecturas");
  const save = async (name, steps) => { const path = join(parent, `${name}.jsonl`); await writeFile(path, claudeTranscript("Trabaja", steps).replaceAll(JSON.stringify(ROOT), JSON.stringify(root))); return path; };
  const session = await save("sesion", CASE[0].steps);
  for (let turn = 0; turn < 3; turn += 1) await recordSessionUsage({ project: root, host: "claude", input: { session_id: "s1", transcript_path: session } });
  await recordSubagentMetrics({ project: root, input: { agent_id: "dev", session_id: "s1", agent_transcript_path: await save("dev", CASE[1].steps) } });
  const { reads } = await summarizeSubagentMetrics({ project: root });
  assert.equal(reads.agents, 2);
  assert.equal(reads.by_role.orchestrator.rereads, 1, "volvió a leer CURRENT.json");
  assert.ok(reads.by_role["sin-delegacion"].known_files >= 1, "src/carrito.mjs ya lo había leído la sesión");
  assert.equal(reads.top_files[0].path, "src/carrito.mjs");
  assert.doesNotMatch(await readFile(usageLedgerPath(root), "utf8"), /carrito\.mjs/, "los ficheros no engordan el registro");
  assert.ok((await stat(join(harnessPaths(root).runtime, "metrics", "reads"))).isDirectory());
});
