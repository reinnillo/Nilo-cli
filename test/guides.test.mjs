import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { roleMatrixDoctor } from "#agents/agents";
import { GUIDE_TOPICS, readGuide } from "#agents/guides";
import { NEXT_GUIDES } from "#work/next";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(PACKAGE, "bin", "nilo.mjs");

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-guides-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Guias" }));
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

// Los tamaños de 5.11.0 que motivaron X2: el adaptador y los dos prompts que
// más pesaban en cada sesión.
const MEDIDO_EN_5_11 = Object.freeze({ adapter: 8109, orchestrator: 12194, auditor: 7138 });

test("el adaptador cabe en 2 KB y los prompts de orchestrator y auditor bajan al menos a la mitad", async () => {
  const size = async (path) => Buffer.byteLength(await readFile(join(PACKAGE, "templates", path), "utf8"));
  assert.ok(await size("root/INSTRUCTIONS.md") < 2048, "el adaptador raíz supera 2 KB");
  assert.ok(await size("prompts/orchestrator.md") <= MEDIDO_EN_5_11.orchestrator / 2);
  assert.ok(await size("prompts/auditor.md") <= MEDIDO_EN_5_11.auditor / 2);
});

// Partir el trabajo (PL1, 1.4.1): un solo criterio («¿útil en producción sola?») juntó la subida de facturas y su
// lectura con IA, que manda datos fuera y pedía otra aprobación. La guía da cuatro, basta uno para separar, y la
// lista de partes se enseña al propietario antes de escribir el árbol.
test("la guía de initiatives separa partes con cuatro criterios y enseña la lista antes del árbol", async () => {
  const guide = await readFile(join(PACKAGE, "templates", "nilo", "guides", "initiatives.md"), "utf8");
  const section = guide.slice(guide.indexOf("## Splitting the work"), guide.indexOf("## What to declare"));
  assert.match(section, /One is enough to separate it/);
  for (const criterion of [/1\. It publishes on its own/, /2\. It is tested on its own/, /3\. It depends on an external service or another approval/,
    /4\. It uses other data or permissions/]) assert.match(section, criterion);
  assert.match(section, /read them with AI[^]*\(criterion 3\): they are two initiatives/);
  assert.match(section, /show the owner the list before writing the tree/);
  assert.match(await readFile(join(PACKAGE, "templates", "nilo", "guides", "planning.md"), "utf8"), /four criteria/);
  assert.match(await readFile(join(PACKAGE, "templates", "prompts", "orchestrator.md"), "utf8"),
    /Before the tree, show the\s+owner the parts with their order/);
});

// Un ejecutor que falla antes del comando (C4, 21.0.0) no es un fallo de Nilo ni un
// resultado: el adaptador lo dice, con el diagnóstico de sólo lectura y la evidencia mínima.
test("el adaptador trata el fallo del ejecutor como incidente de entorno con diagnóstico de sólo lectura", async () => {
  const adapter = await readFile(join(PACKAGE, "templates", "root", "INSTRUCTIONS.md"), "utf8");
  const section = adapter.slice(adapter.indexOf("## If you cannot run Nilo"));
  assert.ok(section.startsWith("## If you cannot run Nilo"));
  assert.match(section, /fails before the command/);
  assert.match(section, /is the environment's, not Nilo's/);
  assert.match(section, /not a\s+result and changing Nilo does not fix it/);
  assert.match(section, /Diagnose read-only/);
  assert.match(section, /ask for `codex --version` and `nilo doctor`/);
});

test("cada guía que next puede nombrar existe, se instala y sólo cita comandos que la CLI tiene", async (t) => {
  const plantillas = (await readdir(join(PACKAGE, "templates", "nilo", "guides"))).map((name) => name.replace(/\.md$/, "")).sort();
  assert.deepEqual(plantillas, [...GUIDE_TOPICS].sort(), "toda guía declarada tiene plantilla y viceversa");
  for (const topic of NEXT_GUIDES) assert.ok(GUIDE_TOPICS.includes(topic), `next nombra ${topic}, que no es una guía`);

  const help = execFileSync(process.execPath, [CLI, "help", "--all"], { encoding: "utf8" });
  const known = new Set([...help.matchAll(/^\s{2}nilo ([a-z0-9:_-]+)/gm)].map((match) => match[1]));
  const data = await fixture("instaladas"); t.after(data.cleanup);
  for (const topic of GUIDE_TOPICS) {
    const guide = await readGuide({ project: data.root, topic });
    assert.equal(guide.source, "project", `${topic} no se instaló en .Nilo/guides`);
    for (const [, command] of guide.content.matchAll(/`nilo ([a-z][a-z0-9:_-]*)/g)) assert.ok(known.has(command), `${topic} cita nilo ${command}, que no existe`);
    assert.equal(execFileSync(process.execPath, [CLI, "guide", topic, "--project", data.root], { encoding: "utf8" }), guide.content);
  }
  await assert.rejects(() => readGuide({ project: data.root, topic: "inventada" }), /GUIDE-UNKNOWN/);
});

test("next nombra la guía del momento: un bloqueo manda sobre el comando", async (t) => {
  const data = await fixture("next"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-GUIA", goal: "Unit para comprobar la guía que nombra next",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const payload = await nextAction({ project: data.root });
  assert.match(payload.next.command, /^nilo claim /);
  assert.equal(payload.next.guide, "claim-handoff");
  for (const blocker of payload.blockers.filter((entry) => entry.guide)) assert.ok(NEXT_GUIDES.includes(blocker.guide));
});

test("roles:doctor exige las guías que next nombra, y upgrade las repone con preview", async (t) => {
  const data = await fixture("doctor"); t.after(data.cleanup);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  await rm(join(data.root, ".Nilo", "guides"), { recursive: true, force: true });
  const roto = await roleMatrixDoctor(data.root);
  assert.equal(roto.ok, false);
  assert.ok(roto.errors.some((error) => /guide audit: next la nombra y falta/.test(error)));
  // Sin la guía instalada, next sigue apuntando a algo legible: la del paquete.
  assert.equal((await readGuide({ project: data.root, topic: "audit" })).source, "package");

  const preview = await applyUpgrade({ project: data.root });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/guides/audit.md" && entry.action === "create"));
  await assert.rejects(() => readFile(join(data.root, ".Nilo", "guides", "audit.md")), "preview no escribe");
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

test("upgrade adelgaza el adaptador de un proyecto ya montado", async (t) => {
  const data = await fixture("adaptador"); t.after(data.cleanup);
  const original = await readFile(join(data.root, "CLAUDE.md"), "utf8");
  const changed = `# Adaptador anterior\n\n${"texto largo de otra versión\n".repeat(300)}`;
  await writeFile(join(data.root, "CLAUDE.md"), changed, "utf8");
  await assert.rejects(applyUpgrade({ project: data.root, apply: true }), /gestionado fue modificado/);
  assert.equal(await readFile(join(data.root, "CLAUDE.md"), "utf8"), changed);
  await writeFile(join(data.root, "CLAUDE.md"), original, "utf8");
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await readFile(join(data.root, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  const adapter = await readFile(join(data.root, "AGENTS.md"), "utf8");
  assert.ok(Buffer.byteLength(adapter) < 2048);
  assert.match(adapter, /nilo guide TOPIC/);
});
