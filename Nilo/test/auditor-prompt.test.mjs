import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// El certificado que `close` exige no lo genera nadie por sí solo: si nadie le
// da al auditor el orden exacto, depende de que lo descubra. Desde 5.13.0 el
// orden vive en la guía `certification`, que `next` nombra al llegar a la
// auditoría, y el prompt del auditor remite a ella.
test("la guía de certificación da el orden completo hasta el certificado, y sólo cita comandos que existen", async () => {
  const auditor = await readFile(join(root, "templates", "prompts", "auditor.md"), "utf8");
  assert.match(auditor, /nilo guide certification/, "el núcleo del auditor remite a la guía");
  const prompt = await readFile(join(root, "templates", "nilo", "guides", "certification.md"), "utf8");
  // Desde 5.12.0 el orden es uno más la excepción: code:run:audit certifica el PASS,
  // y la vía con aprobación humana y la certificación separada van después, como excepción.
  const order = ["claim --id", "code:run:audit", "execution:plan", "execution:rebind", "quality:plan", "quality:approve", "quality:run", "audit:create", "release --id"];
  const positions = order.map((fragment) => prompt.indexOf(`nilo ${fragment}`));
  positions.forEach((position, index) => assert.notEqual(position, -1, `falta \`nilo ${order[index]}\``));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, "los pasos están fuera de orden");
  assert.match(prompt, /no sueltes el claim/);
  assert.match(prompt, /--owner AGENT_ID/);
  assert.match(prompt, /no extiende vencimientos/);

  const help = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--help"], { cwd: root, encoding: "utf8" }).stdout;
  const known = new Set([...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]));
  for (const [, command] of `${prompt}\n${auditor}`.matchAll(/`nilo ([a-z0-9:_-]+)/g)) assert.ok(known.has(command), `se cita nilo ${command}, que la CLI no tiene`);
});
