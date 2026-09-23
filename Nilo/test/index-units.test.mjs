import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sha256 } from "#core/json";
import { claimWorkItem } from "#work/claims";
import { createDelegation, startAgentSession } from "#agents/agents";
import { developerBrief, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { buildProjectIndex, unitIndexWarnings } from "#knowledge/project-index";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-index-units-${process.pid}`);

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const UNIT = "UNIT-LECTURA";
const unidad = (overrides = {}) => ({
  id: UNIT, title: "Cambiar el objetivo",
  objective: { outcome: "objetivo exporta la version dos", non_goals: ["Tocar el resto"] },
  scope: { read_paths: ["src/**", "test/**"], write_paths: ["src/objetivo.mjs"], forbidden_paths: [], max_files_changed: 2 },
  contract: { inputs: ["Nada"], outputs: ["objetivo version dos"], invariants: ["Firma estable"], edge_cases: ["Ninguno"] },
  implementation_guidance: { required: ["Mantener el export"], forbidden: ["Anadir dependencias"], references: [] },
  acceptance: { checks: ["La suite termina en verde"], test_command: "node --test test/objetivo.test.mjs" },
  ...overrides,
});

async function proyecto({ indexed = true, unit = unidad() } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-index-units-"));
  const created = join(parent, "lectura");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Lectura" }));
  const files = {
    "src/objetivo.mjs": "import { dependencia } from \"./zz-dependencia.mjs\";\nexport const objetivo = dependencia;\n",
    "src/zz-dependencia.mjs": "export const dependencia = 1;\n",
    "src/zz-usuario.mjs": "import { objetivo } from \"./objetivo.mjs\";\nexport const usa = objetivo;\n",
    "test/objetivo.test.mjs": "import { objetivo } from \"../src/objetivo.mjs\";\n",
  };
  for (let index = 0; index < 200; index += 1) files[`src/a-${String(index).padStart(3, "0")}.mjs`] = `export const relleno${index} = ${index};\n`;
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), content, "utf8");
  }
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Cambiar el objetivo leyendo lo que lo rodea", risk: "medium",
    readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks, tests: [unit.acceptance.test_command],
    kind: "code", codeUnit: unit, assignedRole: "developer" });
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  if (indexed) await buildProjectIndex({ project: root });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("con índice, la lectura priorizada pone primero lo relacionado con lo que se escribe", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const { context } = await developerBrief({ project: data.root, id: UNIT });
  assert.equal(context.allowed_read_files_total, 204);
  assert.deepEqual(context.allowed_read_files.slice(0, 4),
    ["src/objetivo.mjs", "src/zz-dependencia.mjs", "test/objetivo.test.mjs", "src/zz-usuario.mjs"],
    "lo que escribe, lo que importa, su prueba y quien lo importa, por delante de 200 ficheros de relleno");
});

test("sin índice, la lectura se prioriza como siempre", async (t) => {
  const data = await proyecto({ indexed: false }); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const { context } = await developerBrief({ project: data.root, id: UNIT });
  assert.deepEqual(context.allowed_read_files.slice(0, 3), ["src/objetivo.mjs", "src/a-000.mjs", "src/a-001.mjs"]);
});

test("el orden se fija al abrir la ronda: un import nuevo no cambia el brief que se registra", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const session = await startAgentSession({ project: data.root, provider: "codex", supportsSubagents: true, workItemId: UNIT });
  const claim = await claimWorkItem({ project: data.root, id: UNIT, owner: "dev-k4", role: "developer", ttlSeconds: 900 });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: UNIT, role: "developer", agentId: "dev-k4",
    objective: "Cambiar el objetivo en la prueba de K4", skillDecision: { mode: "none", reason: "Sin capacidades extra." } });
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const { prompt } = await developerBrief({ project: data.root, id: UNIT });
  await writeFile(join(data.root, "src", "objetivo.mjs"), "import { relleno7 } from \"./a-007.mjs\";\nexport const objetivo = relleno7;\n", "utf8");
  const run = await recordDeveloperRound({ project: data.root, id: UNIT, agentId: "dev-k4", claimId: claim.claim_id,
    delegationId: delegation.delegation_id, response: { summary: "Objetivo pasa a la version dos", files_changed: ["src/objetivo.mjs"],
      assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  assert.equal(run.rounds[0].developer.prompt_sha256, sha256(prompt));
});

test("code:unit:validate avisa con el índice de lo que el contrato no dice, sin convertirlo en error", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const nuevo = unidad({ scope: { ...unidad().scope, write_paths: ["src/objetivo.mjs", "src/inexistente.mjs"] },
    acceptance: { checks: ["La version responde"], test_command: "node --version" } });
  const avisos = await unitIndexWarnings({ project: data.root, unit: nuevo });
  assert.ok(avisos.some((aviso) => /src\/inexistente\.mjs no existe/.test(aviso)));
  assert.ok(avisos.some((aviso) => /radio de impacto: 1 fichero\(s\).*src\/zz-usuario\.mjs/.test(aviso)));
  assert.ok(avisos.some((aviso) => /no ejecuta ninguna de las pruebas relacionadas.*test\/objetivo\.test\.mjs/.test(aviso)));

  const declarado = unidad({ scope: { ...unidad().scope, write_paths: ["src/objetivo.mjs", "src/nuevo.mjs", "src/zz-usuario.mjs"] },
    contract: { ...unidad().contract, outputs: ["Crea src/nuevo.mjs con el helper"] } });
  assert.deepEqual(await unitIndexWarnings({ project: data.root, unit: declarado }), [],
    "creación declarada, importadores dentro del alcance y la prueba relacionada en la aceptación");
  assert.deepEqual(await unitIndexWarnings({ project: data.root, unit: unidad({ acceptance: { checks: ["ok"], test_command: "npm test" } }) })
    .then((list) => list.filter((aviso) => /pruebas relacionadas/.test(aviso))), [], "un runner completo ejecuta las relacionadas");

  await writeFile(join(data.root, "unit.json"), JSON.stringify(nuevo), "utf8");
  const salida = JSON.parse(execFileSync(process.execPath, [CLI, "code:unit:validate", "--unit", "unit.json", "--project", data.root],
    { encoding: "utf8", env: { ...process.env, NILO_AGENT: "" } }));
  assert.equal(salida.id, UNIT, "la unit sigue siendo válida");
  assert.ok(salida.warnings.some((aviso) => /radio de impacto/.test(aviso)));

  const sinIndice = await proyecto({ indexed: false }); t.after(sinIndice.cleanup);
  assert.deepEqual(await unitIndexWarnings({ project: sinIndice.root, unit: nuevo }), []);
});
