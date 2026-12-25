/**
 * El caso con el que se mide qué se relee (X0, 1.8.0): una unit de principio a fin con la
 * sesión que la dirige y sus agentes, escrita como la escribe Claude Code. No depende del
 * reloj ni del disco: dos pasadas dan lo mismo, y es contra lo que se compara un cambio
 * en cómo reciben los agentes su contexto (`docs/reads-baseline.md`).
 */

export const ROOT = process.platform === "win32" ? "C:\\caso" : "/caso";
const START = Date.parse("2026-01-01T10:00:00.000Z");
/** Un fichero de `count` líneas de 40 bytes, sin el salto final. */
const content = (path, from, to) => Array.from({ length: to - from + 1 }, (_, index) => `${path}:${from + index} `.padEnd(39, "-")).join("\n");

/** Un transcript: cada paso es un turno del modelo con sus llamadas y lo que devolvieron. */
export function claudeTranscript(prompt, steps, { minute = 0 } = {}) {
  let at = START + minute * 60_000; let context = 10_000; let call = 0; const lines = [];
  const push = (entry, ms) => { at += ms; lines.push(JSON.stringify({ cwd: ROOT, timestamp: new Date(at).toISOString(), ...entry })); };
  push({ type: "user", message: { role: "user", content: prompt } }, 0);
  for (const [index, step] of [...steps, []].entries()) {
    const id = `m${minute}-${index}`;
    const calls = step.map((entry) => ({ ...entry, id: `t${minute}-${call += 1}` }));
    push({ type: "assistant", message: { id, model: "claude-opus-5-5", usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: context, output_tokens: 100 },
      content: calls.length ? calls.map((entry) => ({ type: "tool_use", id: entry.id, name: entry.name, input: entry.input })) : [{ type: "text", text: "Listo" }] } }, 2000);
    context += 100;
    for (const entry of calls) {
      push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: entry.id, content: entry.output, ...(entry.failed ? { is_error: true } : {}) }] } }, 500);
      // Cuatro bytes por token: el caso fija la proporción, no la supone el contador.
      context += Math.round(Buffer.byteLength(entry.output) / 4);
    }
  }
  return `${lines.join("\n")}\n`;
}

export const read = (path, from = 1, to = 100) => ({ name: "Read", input: { file_path: path, ...(from > 1 ? { offset: from, limit: to - from + 1 } : {}) }, output: content(path, from, to) });
export const shell = (command, output = "ok") => ({ name: "Bash", input: { command }, output });
export const edit = (path) => ({ name: "Edit", input: { file_path: path }, output: "ok" });

const UNIT = "tienda/U-001";
/** Quién trabaja la unit, en orden. */
export const CASE = Object.freeze([
  { source: "session", key: "session:s1", session_id: "s1", role: "orchestrator", minute: 0, steps: [
    [read(".Nilo/CURRENT.json", 1, 40)], [read(".Nilo/prompts/orchestrator.md", 1, 80)], [read("src/carrito.mjs", 1, 200)], [read(".Nilo/CURRENT.json", 1, 40)]] },
  { source: "subagent", key: "agent:dev", session_id: "s1", role: "developer", unit: UNIT, minute: 10, steps: [
    [read(".Nilo/prompts/developer.md", 1, 60)], [shell(`nilo brief --role developer --id ${UNIT}`)], [read("src/carrito.mjs", 1, 200)], [read("src/precio.mjs", 1, 100), read("test/carrito.test.mjs", 1, 120)],
    [edit("src/carrito.mjs")], [read("src/carrito.mjs", 81, 120)], [read("src/precio.mjs", 51, 150)], [shell("node --test")]] },
  { source: "subagent", key: "agent:aud", session_id: "s1", role: "auditor", unit: UNIT, minute: 20, steps: [
    [read(".Nilo/prompts/auditor.md", 1, 80)], [shell(`nilo brief --role auditor --id ${UNIT}`)], [shell("git diff")], [read("src/carrito.mjs", 1, 200)], [read("test/carrito.test.mjs", 1, 120)]] },
  { source: "subagent", key: "agent:dbg", session_id: "s1", role: "debugger", unit: UNIT, minute: 30, steps: [
    [read(".Nilo/prompts/debugger.md", 1, 50)], [shell(`nilo brief --role debugger --id ${UNIT}`)], [read("src/carrito.mjs", 1, 200)], [shell("sed -n '1,50p' src/precio.mjs", content("src/precio.mjs", 1, 50))]] },
  { source: "subagent", key: "agent:exp", session_id: "s1", role: "explorer", minute: 40, steps: [
    [read(".Nilo/prompts/explorer.md", 1, 50)], [shell("cat .Nilo/CURRENT.json; ls src")], [read("src/precio.mjs", 1, 100)]] },
]);
