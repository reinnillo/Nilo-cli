import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HOST_EVENTS, providerGuarantees } from "#agents/hooks";

/**
 * La matriz de compatibilidad por host es verificable (C5, 21.0.0): la que lee el
 * propietario en `docs/agent-delegation.md` sale del mismo modelo que
 * `agents:doctor`. Si una garantía gana o pierde su hook en un proveedor, o la
 * versión contrastada de Codex cambia, esta prueba falla hasta que la
 * documentación lo diga.
 */

const DOC = new URL("../docs/agent-delegation.md", import.meta.url);
const STATE = { hook: "hook", unsupported: "no soportado" };

async function matrix() {
  const text = await readFile(DOC, "utf8");
  const start = text.indexOf("## Compatibilidad por host");
  assert.ok(start >= 0, "la documentación tiene la sección de compatibilidad por host");
  const end = text.indexOf("\n## ", start + 1);
  const section = text.slice(start, end < 0 ? undefined : end);
  const rows = new Map();
  for (const line of section.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([a-z]+)`\s*\|([^|]*)\|([^|]*)\|/);
    if (match) rows.set(match[1], { claude: match[2].trim(), codex: match[3].trim() });
  }
  return { section, rows };
}

test("la matriz de compatibilidad documenta cada garantía con el estado que le da el modelo de hooks", async () => {
  const { section, rows } = await matrix();
  for (const provider of ["claude", "codex"]) {
    const guarantees = providerGuarantees(provider);
    for (const { guarantee } of guarantees.hook_installed) assert.equal(rows.get(guarantee)?.[provider], STATE.hook, `${provider} ${guarantee}`);
    for (const { guarantee } of guarantees.unsupported) assert.equal(rows.get(guarantee)?.[provider], STATE.unsupported, `${provider} ${guarantee}`);
  }
  const documented = new Set([...providerGuarantees("claude").hook_installed, ...providerGuarantees("claude").unsupported].map((entry) => entry.guarantee));
  assert.deepEqual([...rows.keys()].sort(), [...documented].sort(), "la matriz no nombra garantías que el modelo no tiene");
  assert.match(section, new RegExp(`Codex CLI ${HOST_EVENTS.codex.verified.replaceAll(".", "\\.")}`), "nombra la versión de Codex contrastada");
});
