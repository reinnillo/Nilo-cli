import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readSessionUsage, responseUsage, totalTokens, updateSessionUsage } from "#runtime/transcript-usage";
import { subagentMetricsPath, subagentSessionTokens, transcriptMetrics } from "#runtime/subagent-metrics";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tokens-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tokens" }));
  return { parent, root: await resolveProject(created) };
}

const usage = (input, output, read = 0, creation = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: creation });
/** Una respuesta del modelo como la escribe Claude Code: una línea por bloque, todas con el mismo id y el mismo usage. */
const response = (id, tokens, blocks = 1) => Array.from({ length: blocks }, (_, index) =>
  JSON.stringify({ type: "assistant", message: { id, model: "claude-opus-5-5", usage: tokens, content: [{ type: "text", text: `bloque ${index}` }] } }));
const user = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });

test("el sumador cuenta cada respuesta una vez, por su message.id, aunque venga en varias líneas o repetida", () => {
  const lines = [user("hola"), ...response("m1", usage(10, 5, 100), 3), "{ línea rota", ...response("m2", usage(20, 7)), ...response("m1", usage(10, 5, 100))];
  const responses = responseUsage(lines);
  assert.deepEqual([...responses.keys()], ["m1", "m2"]);
  assert.equal(totalTokens([...responses.values()].reduce((sum, tokens) => ({ input: sum.input + tokens.input, output: sum.output + tokens.output,
    cache_read: sum.cache_read + tokens.cache_read, cache_creation: sum.cache_creation + tokens.cache_creation }), { input: 0, output: 0, cache_read: 0, cache_creation: 0 })), 142);
  // Las métricas de un subagente usan el mismo sumador: el mismo transcript da los mismos tokens.
  assert.deepEqual(transcriptMetrics(lines.join("\n")).tokens, { input: 30, output: 12, cache_creation: 0, cache_read: 100 });
});

test("la sesión se suma de forma incremental: un transcript que crece entre dos lecturas suma cada respuesta una sola vez", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const transcript = join(parent, "sesion.jsonl");
  await writeFile(transcript, `${[user("empieza"), ...response("m1", usage(100, 10, 1000), 2)].join("\n")}\n`);
  const first = await updateSessionUsage(root, "sesion-1", transcript);
  assert.deepEqual(first.tokens, { input: 100, output: 10, cache_creation: 0, cache_read: 1000 });
  assert.equal(first.total, 1110);

  // Crece: el resto de m1 (mismo id) y una respuesta nueva a medio escribir.
  await appendFile(transcript, `${response("m1", usage(100, 10, 1000))[0]}\n${response("m2", usage(50, 5))[0].slice(0, 30)}`);
  const second = await updateSessionUsage(root, "sesion-1", transcript);
  assert.equal(second.total, 1110, "m1 ya estaba contada y la línea a medio escribir no se consume");
  await appendFile(transcript, `${response("m2", usage(50, 5))[0].slice(30)}\n`);
  const third = await updateSessionUsage(root, "sesion-1", transcript);
  assert.equal(third.total, 1165);
  assert.deepEqual((await readSessionUsage(root, "sesion-1")).tokens, { input: 150, output: 15, cache_creation: 0, cache_read: 1000 });
  // Sin crecer, no cambia nada.
  assert.equal((await updateSessionUsage(root, "sesion-1", transcript)).total, 1165);

  // Un transcript más corto que lo leído es otro fichero: se suma desde el principio.
  await writeFile(transcript, `${response("n1", usage(1, 1))[0]}\n`);
  assert.equal((await updateSessionUsage(root, "sesion-1", transcript)).total, 2);
});

test("sub suma lo que consumieron los subagentes terminados de esa sesión, aparte de la sesión principal", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await mkdir(join(root, ".Nilo", "runtime", "metrics"), { recursive: true });
  // Cada subagente con su agent_id: dos de la sesión y uno de otra (M1, 20.1.0: un agent_id es un subagente).
  const line = (agent, session, tokens) => JSON.stringify({ agent_id: agent, session_id: session, tokens });
  await writeFile(subagentMetricsPath(root), [line("a", "sesion-2", { input: 10, output: 20, cache_creation: 30, cache_read: 40 }),
    line("b", "otra", { input: 1000, output: 0, cache_creation: 0, cache_read: 0 }), line("c", "sesion-2", { input: 1, output: 2, cache_creation: 3, cache_read: 4 })].join("\n") + "\n");
  const sub = await subagentSessionTokens(root, "sesion-2");
  assert.deepEqual(sub, { tokens: { input: 11, output: 22, cache_creation: 33, cache_read: 44 }, total: 110, subagents: 2 });

  const transcript = join(parent, "sesion-2.jsonl");
  await writeFile(transcript, `${response("m1", usage(5, 5))[0]}\n`);
  await updateSessionUsage(root, "sesion-2", transcript);
  const session = await readSessionUsage(root, "sesion-2");
  assert.deepEqual({ tokens: session.tokens, total: session.total }, { tokens: { input: 5, output: 5, cache_creation: 0, cache_read: 0 }, total: 10 });
  assert.deepEqual(await subagentSessionTokens(root, "sesion-2"), sub, "la sesión principal no se mezcla con sus subagentes");

  // Otra parada de "a" trae su transcript acumulado: sustituye a la anterior, no se suma.
  await appendFile(subagentMetricsPath(root), `${line("a", "sesion-2", { input: 12, output: 20, cache_creation: 30, cache_read: 40 })}\n`);
  assert.deepEqual((await subagentSessionTokens(root, "sesion-2")).tokens, { input: 13, output: 22, cache_creation: 33, cache_read: 44 });
});
