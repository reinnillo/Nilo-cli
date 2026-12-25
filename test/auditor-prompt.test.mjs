import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// Si nadie le da al auditor el orden exacto, depende de que lo descubra. Desde 5.13.0 el orden vive en la guía
// `audit` (`certification` hasta 13.0.0), que `next` nombra al llegar a la auditoría, y el prompt del auditor remite a ella. Desde 9.0.0
// el PASS de `code:block:audit` lleva las units del bloque a DONE: no hay recibo ni cierre aparte (U1).
test("la guía de auditoría da el orden completo hasta DONE, y sólo cita comandos que existen", async () => {
  const auditor = await readFile(join(root, "templates", "prompts", "auditor.md"), "utf8");
  assert.match(auditor, /nilo guide audit/, "el núcleo del auditor remite a la guía");
  const prompt = await readFile(join(root, "templates", "nilo", "guides", "audit.md"), "utf8");
  // El orden es el claim del bloque, su estado y su auditoría; un finding DIRECT-CANDIDATE abierto se verifica en ella (U3).
  const order = ["claim --block", "code:block:show", "code:block:audit"];
  const positions = order.map((fragment) => prompt.indexOf(`nilo ${fragment}`));
  positions.forEach((position, index) => assert.notEqual(position, -1, `falta \`nilo ${order[index]}\``));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, "los pasos están fuera de orden");
  assert.match(prompt, /`DONE`/, "la guía dice que el PASS lleva la unit a DONE");
  assert.match(prompt, /claim is released automatically/, "la guía dice que el PASS suelta el claim");
  assert.match(prompt, /--owner AGENT_ID/);
  assert.match(prompt, /"finding": "ID", "status": "PASS"/, "la guía da el check que verifica un hallazgo");
  assert.doesNotMatch(prompt, /quality:plan|quality:run|--quality-plan/, "sin Quality Plan ni Quality Run");

  const help = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "help", "--all"], { cwd: root, encoding: "utf8" }).stdout;
  const known = new Set([...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]));
  for (const [, command] of `${prompt}\n${auditor}`.matchAll(/`nilo ([a-z0-9:_-]+)/g)) assert.ok(known.has(command), `se cita nilo ${command}, que la CLI no tiene`);
});
