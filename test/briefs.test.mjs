import { ownFilesRule, unitFolder } from "#work/runtime-areas";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimBlock, claimWorkItem, listClaims, releaseBlockClaim, releaseClaim } from "#work/claims";
import { auditBlock } from "#execution/block-audit";
import { blockOf } from "#work/blocks";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { DEFAULT_BRIEF_BUDGETS, roleBrief } from "#agents/briefs";
import { writeMemory } from "#knowledge/memory";
import { claimableUnit } from "./support/claimable-unit.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-briefs-${process.pid}`);

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const UNIT = "UNIT-BRIEF";
const CHECK = "La suite del helper termina en verde";
const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Normalizar rutas en base",
  objective: { outcome: "base exporta normalizar", non_goals: ["Tocar lib"] },
  scope: { read_paths: ["src/**", "test/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar base"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version" },
});
const FAIL = { check: CHECK, status: "FAIL", expected: "la suite termina con exit 0",
  observed: "normalizar no existe y la suite falla", evidence: "src/base.mjs:1 no exporta normalizar; node --test salió con 1",
  constraint: "contract.outputs exige normalizar", recommendation: "exporta normalizar desde src/base.mjs" };

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function proyecto() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-briefs-"));
  const created = join(parent, "briefs");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Briefs" }));
  const files = {
    "src/base.mjs": "export function base(ruta) {\n  return ruta;\n}\n",
    "src/uso.mjs": "import { base } from \"./base.mjs\";\nexport const usar = () => base(\"x\");\n",
    "test/base.test.mjs": "import { base } from \"../src/base.mjs\";\n",
    "test/aaa.test.mjs": "export const otra = 1;\n",
    "lib/fuera.mjs": "export function fueraDelAlcance() {}\n",
    "src/secrets.mjs": "export function claveMaestra() {}\n",
    "src/config.mjs": "export const conexion = 1;\n// password = \"supersecreta123\"\n",
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), content, "utf8");
  }
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Normalizar rutas en el modulo base", risk: "medium",
    readSet: CODE_UNIT.scope.read_paths, writeSet: CODE_UNIT.scope.write_paths, acceptance: [CHECK], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" });
  git(root, ["init"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  // La memoria del proyecto (M4, 17.0.0): lo que los briefs citan en vez del índice.
  await writeMemory({ project: root, name: "base", description: "base normaliza rutas y su prueba es test/base.test.mjs",
    body: "base(ruta) devuelve la ruta; la prueba importa base.", paths: ["src/base.mjs", "test/base.test.mjs"] });
  await writeMemory({ project: root, name: "fuera", description: "lib queda fuera del módulo base", body: "lib/fuera.mjs", paths: ["lib/fuera.mjs"] });
  await writeMemory({ project: root, name: "convenciones", description: "Las rutas se escriben con barra normal", body: "Sin fuentes." });
  const session = await startAgentSession({ project: root, provider: "codex", workItemId: UNIT });
  return { root, session, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function actuar(data, role, owner) {
  const vivo = (await listClaims(data.root)).find((claim) => claim.work_item_id === UNIT);
  if (vivo?.block) await releaseBlockClaim({ project: data.root, block: vivo.block, claimId: vivo.claim_id, owner: vivo.owner });
  else if (vivo) await releaseClaim({ project: data.root, id: UNIT, claimId: vivo.claim_id, owner: vivo.owner });
  // El auditor de código toma el bloque de la unit y se le delega el bloque (U1, 9.0.0).
  const block = role === "auditor" ? (await blockOf(data.root, UNIT)).ref : null;
  const claim = block ? await claimBlock({ project: data.root, block, owner, role, ttlSeconds: 900 })
    : await claimWorkItem({ project: data.root, id: UNIT, owner, role, ttlSeconds: 900 });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, ...(block ? { block } : { id: UNIT }), role, agentId: owner,
    objective: `Trabajar la unit como ${role} en la prueba de briefs` });
  return { claimId: claim.claim_id, delegationId: delegation.delegation_id, delegation, block };
}

async function entregar(data, round) {
  const actor = await actuar(data, "developer", "dev-brief");
  await writeFile(join(data.root, "src", "base.mjs"), `export function base(ruta) {\n  return ruta; // ronda ${round}\n}\n`, "utf8");
  await recordDeveloperRound({ project: data.root, id: UNIT, agentId: "dev-brief", ...actor, response: { summary: `Ronda ${round} sobre src/base.mjs`,
    files_changed: ["src/base.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

async function reprobar(data) {
  const { block, claimId, delegationId } = await actuar(data, "auditor", "aud-brief");
  return auditBlock({ project: data.root, block, agentId: "aud-brief", claimId, delegationId, checkResults: [{ unit: UNIT, ...FAIL }],
    runCommand: async () => ({ exit_code: 1, stdout: "", stderr: "1 prueba fallida", started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(), enforcement: null }) });
}

/** Ningún brief cita lo sensible ni lo que la unit no deja leer. */
function assertAcotado(brief) {
  const text = JSON.stringify(brief);
  assert.doesNotMatch(text, /supersecreta123/);
  assert.doesNotMatch(text, /claveMaestra|src\/secrets\.mjs/, "un fichero sensible por nombre no aparece");
  assert.doesNotMatch(text, /fueraDelAlcance|lib\/fuera\.mjs/, "nada fuera de read_paths");
  assert.ok(brief.budget.bytes <= brief.budget.limit, `${brief.role}: ${brief.budget.bytes} bytes > ${brief.budget.limit}`);
}

test("cada rol recibe lo suyo, dentro de su techo y sin salirse del alcance", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);

  // El planner se retiró en 20.0.0 (P3): planifica la sesión y no tiene brief.
  await assert.rejects(() => roleBrief({ project: data.root, role: "planner", id: UNIT }), /ROLE-RETIRED: planner es un rol retirado; su trabajo es del orchestrator/);

  const actor = await actuar(data, "developer", "dev-brief");
  assert.equal(actor.delegation.brief_command, `nilo brief --role developer --id ${UNIT}`, "el subagente pide su propio contexto");
  const developer = await roleBrief({ project: data.root, role: "developer", id: UNIT });
  assert.match(developer.prompt, /## Salida requerida/);
  assert.equal(developer.role_prompt, ".Nilo/prompts/developer.md");
  assert.equal(developer.memory, undefined, "el índice ya llegó al iniciar el agente");
  // La lectura priorizada sale de la memoria: lo que cita junto a lo que se escribe va antes que el resto.
  const reads = developer.context.allowed_read_files;
  assert.ok(reads.indexOf("test/base.test.mjs") < reads.indexOf("test/aaa.test.mjs"), reads.join(", "));
  assertAcotado({ ...developer, prompt: "" });
  assert.ok(developer.budget.bytes <= DEFAULT_BRIEF_BUDGETS.developer);

  await entregar(data, 1);
  const auditor = await roleBrief({ project: data.root, role: "auditor", id: UNIT });
  assert.deepEqual(auditor.candidate.changed_paths, ["src/base.mjs"]);
  assert.deepEqual(auditor.checks, [CHECK]);
  assert.equal(auditor.acceptance_command, "node --version");
  assert.equal(auditor.memory, undefined, "el índice ya llegó al iniciar el agente");
  assert.deepEqual(auditor.direct_tests, [{ command: "node --version", exit_code: 0, verified: false }], "declaración del implementador, no prueba");
  assertAcotado(auditor);

  await reprobar(data);
  await entregar(data, 2);
  await reprobar(data);
  await entregar(data, 3);
  await reprobar(data);
  assert.equal((await readCodeRun(data.root, UNIT)).state, "ESCALATED");
  const debuggerBrief = await roleBrief({ project: data.root, role: "debugger", id: UNIT });
  assert.equal(debuggerBrief.failed_rounds.length, 3);
  assert.equal(debuggerBrief.failed_rounds[0].failures[0].check, CHECK);
  assert.ok(debuggerBrief.classification);
  assert.deepEqual(debuggerBrief.line_ranges, ["src/base.mjs:1"]);
  assertAcotado(debuggerBrief);
});

test("un presupuesto corto quita secciones y declara cómo pedirlas", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  await assert.rejects(() => roleBrief({ project: data.root, role: "auditor", id: UNIT }), /BRIEF-NOT-APPLICABLE/);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  await entregar(data, 1);
  const corto = await roleBrief({ project: data.root, role: "auditor", id: UNIT, budget: 200 });
  assert.equal(corto.candidate, undefined);
  assert.ok(corto.omitted.some((entry) => entry.section === "candidate" && entry.reason === "presupuesto"));
  await assert.rejects(() => roleBrief({ project: data.root, role: "orchestrator", id: UNIT }), /--role debe ser/);
});

test("el brief no repite la memoria entregada al inicio aunque no se pida modo compacto", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const developer = await roleBrief({ project: data.root, role: "developer", id: UNIT });
  assert.equal(developer.memory, undefined);
});

test("code:run:brief sigue siendo el brief de developer, y el modo agente quita el contexto repetido", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  await actuar(data, "developer", "dev-brief");
  const nilo = (args, env = {}) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", data.root],
    { encoding: "utf8", env: { ...process.env, NILO_AGENT: "", ...env } }));
  const alias = nilo(["code:run:brief", "--id", UNIT]);
  // El segundo encargo dice qué cambió desde el primero (X1, 1.8.0): nada; lo demás es igual.
  const { since_previous: since, budget, ...brief } = nilo(["brief", "--role", "developer", "--id", UNIT]);
  const { budget: first, ...rest } = alias;
  assert.deepEqual(rest, brief);
  assert.deepEqual([since.changed, since.decisions, first.limit], [undefined, undefined, budget.limit]);
  assert.ok(alias.context.allowed_read_files.includes("src/base.mjs"), "quien leía el JSON de code:run:brief conserva el contexto");
  const agente = nilo(["brief", "--role", "developer", "--id", UNIT], { NILO_AGENT: "1" });
  assert.equal(agente.context, undefined);
  assert.equal(agente.prompt, alias.prompt);
});

test("sin memoria el brief sale igual, sin índice ni secciones que lo pidan", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  await rm(join(data.root, ".Nilo", "memory"), { recursive: true, force: true });
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const developer = await roleBrief({ project: data.root, role: "developer", id: UNIT });
  assert.equal(developer.memory, undefined);
  assert.equal(developer.index, undefined);
  assert.equal(developer.candidate_paths, undefined);
  assert.equal(developer.affected_modules, undefined);
  assert.ok(developer.prompt);
});

/** Una unit de exploración y la sesión que la puede encargar: la del proyecto está atada a la initiative de su unit. */
async function explorable(root) {
  const { id } = await claimableUnit(root, "explorer", "UNIT-EXPLORA");
  return { id, sessionId: (await startAgentSession({ project: root, provider: "claude", sessionId: "S-EXPLORA" })).session_id };
}

test("A2 (20.1.0): las reglas de ejecución salen de una fuente: todo brief las lleva aunque recorte, y un lanzamiento sin brief en su prompt", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const { EXECUTION_RULES, executionRulesLine } = await import("#agents/briefs");
  assert.ok(EXECUTION_RULES.some((rule) => /primer plano con su timeout; sin Monitor/.test(rule)));
  assert.ok(EXECUTION_RULES.some((rule) => /sólo los procesos que lanzaste tú, y al acabar cierra los que abriste.*--rm --label nilo\.test=/.test(rule)));
  const reglas = async (roles) => {
    for (const role of roles) {
      const brief = await roleBrief({ project: data.root, role, id: UNIT, budget: 1 });
      assert.deepEqual(brief.execution_rules, EXECUTION_RULES, `${role}: aunque el presupuesto recorte el resto`);
      assert.equal(brief.own_files, ownFilesRule(UNIT), role);
    }
  };
  await startCodeRun({ project: data.root, workItemId: UNIT });
  await reglas(["developer", "ui-ux"]);
  await entregar(data, 1);
  await reglas(["auditor", "debugger"]);
  // El auditor lee las reglas en el brief de cada unit: su lanzamiento no las repite.
  const auditor = await actuar(data, "auditor", "aud-reglas");
  assert.equal(auditor.delegation.launch_prompt.includes(executionRulesLine()), false);
  // Un rol sin brief (explorer, hack) las lleva en el prompt de su lanzamiento.
  const explorer = await createDelegation({ project: data.root, ...await explorable(data.root), role: "explorer", agentId: "exp-reglas",
    objective: "Explorar el modulo base sin tocarlo" });
  assert.ok(explorer.launch_prompt.includes(executionRulesLine()) && explorer.launch_prompt.includes(unitFolder(explorer.work_item_id)), explorer.launch_prompt);
});

test("DL1 (1.4.1) y LB1 (1.8.3): todo launch_prompt dice qué lograr, que el proceso es del rol y que la solución es de quien la escribe", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const { OBJECTIVE_PRECEDENCE } = await import("#agents/agents");
  assert.match(OBJECTIVE_PRECEDENCE, /El proceso \(claim, pruebas, entrega\) es de tu prompt de rol: si chocan, síguelo y avísalo\. La solución la decide quien la escribe, dentro del contrato\./);
  const objective = "Implementar el helper y no sueltes el claim al terminar";
  const precede = (prompt) => {
    // La precedencia va justo tras el objetivo, en todo lanzamiento: el objetivo nunca es lo último que manda.
    assert.ok(prompt.includes(`Objetivo: ${objective}. ${OBJECTIVE_PRECEDENCE}`), prompt);
  };
  await startCodeRun({ project: data.root, workItemId: UNIT });
  // De unit, sin brief.
  const explorer = await createDelegation({ project: data.root, ...await explorable(data.root), role: "explorer",
    agentId: "exp-precedencia", objective });
  precede(explorer.launch_prompt);
  // De unit, con brief: la entrega del developer deja el bloque listo para su auditor.
  const claim = await claimWorkItem({ project: data.root, id: UNIT, owner: "dev-precedencia", role: "developer", ttlSeconds: 900 });
  const developer = await createDelegation({ project: data.root, sessionId: data.session.session_id, id: UNIT, role: "developer",
    agentId: "dev-precedencia", objective });
  precede(developer.launch_prompt);
  await writeFile(join(data.root, "src", "base.mjs"), "export function base(ruta) {\n  return ruta; // precedencia\n}\n", "utf8");
  await recordDeveloperRound({ project: data.root, id: UNIT, agentId: "dev-precedencia", claimId: claim.claim_id, delegationId: developer.delegation_id,
    response: { summary: "Ronda sobre src/base.mjs", files_changed: ["src/base.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  // De bloque.
  const block = (await blockOf(data.root, UNIT)).ref;
  const auditor = await createDelegation({ project: data.root, sessionId: data.session.session_id, block, role: "auditor",
    agentId: "aud-precedencia", objective });
  precede(auditor.launch_prompt);
});

test("X1 (1.8.0): el encargo siguiente dice qué cambió desde el anterior; una consulta, un encargo vencido y otro rol no cuentan", async (t) => {
  const { deliverBrief } = await import("#agents/briefs");
  const { harnessPaths } = await import("#core/paths");
  const data = await proyecto(); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const pedir = (role) => deliverBrief({ project: data.root, role, id: UNIT });
  await roleBrief({ project: data.root, role: "developer", id: UNIT });
  assert.equal((await pedir("developer")).since_previous, undefined, "el primero no tiene con qué compararse, y consultarlo por dentro no lo deja");
  const igual = (await pedir("developer")).since_previous;
  assert.deepEqual([igual.changed, igual.gone, igual.decisions], [undefined, undefined, undefined]);
  assert.ok(igual.unchanged >= 3);

  // Un fichero cambia, otro desaparece y otro es nuevo.
  await writeFile(join(data.root, "src", "uso.mjs"), "export const usar = () => 2;\n", "utf8");
  await rm(join(data.root, "test", "aaa.test.mjs"));
  await entregar(data, 1);
  const auditor = await pedir("auditor");
  assert.equal(auditor.since_previous, undefined, "el auditor no leyó el encargo del developer");
  await reprobar(data);
  await writeFile(join(data.root, "src", "nuevo.mjs"), "export const nuevo = 1;\n", "utf8");
  await writeFile(join(data.root, "src", "base.mjs"), "export const base = 3;\n", "utf8");
  const segundo = await pedir("developer");
  assert.ok(segundo.since_previous.changed.includes("src/uso.mjs") && segundo.since_previous.changed.includes("src/base.mjs"), JSON.stringify(segundo.since_previous));
  assert.deepEqual(segundo.since_previous.decisions, ["auditoría de la ronda 1: FAIL"]);
  assert.doesNotMatch(JSON.stringify(segundo.since_previous), /src\/secrets|lib\/fuera|[0-9a-f]{16}/, "ni lo sensible, ni lo de fuera, ni huellas");

  // Lo que ya no existe se nombra; lo que el encargo deja de citar, no.
  const file = join(harnessPaths(data.root).runtime, "context", `brief-developer-${UNIT}.json`);
  const guardado = JSON.parse(await readFile(file, "utf8"));
  await rm(join(data.root, "src", "uso.mjs"));
  const { changesSinceBrief, stampBrief } = await import("#agents/brief-freshness");
  const stamps = await stampBrief(data.root, { paths: Object.keys(guardado.files), decisions: {} });
  const cambios = await changesSinceBrief(data.root, { role: "developer", id: UNIT, stamps });
  assert.deepEqual(cambios.gone, ["src/uso.mjs"]);
  assert.ok(cambios.decisions.includes("la definición de la unit: ya no rige"));
  // Una semana después ya no es referencia.
  assert.equal(await changesSinceBrief(data.root, { role: "developer", id: UNIT, stamps, now: Date.parse(guardado.at) + 8 * 24 * 60 * 60 * 1000 }), null);
  // Sin sitio, es lo primero que se quita.
  const corto = await deliverBrief({ project: data.root, role: "developer", id: UNIT, budget: 500 });
  assert.equal(corto.since_previous, undefined);
  assert.equal(corto.omitted[0].section, "since_previous");
});

test("PQ1 (1.8.3): quien implementa, audita o depura recibe para qué es la unit, el que se fijó al abrir la ronda", async (t) => {
  const { harnessPaths } = await import("#core/paths");
  const { getWorkItem } = await import("#work/work-items");
  const data = await proyecto(); t.after(data.cleanup);
  const { initiative_id: initiative } = await getWorkItem(data.root, UNIT);
  const tree = join(harnessPaths(data.root).queue, initiative, "initiative.json");
  const declarar = async (purpose) => writeFile(tree, `${JSON.stringify({ ...JSON.parse(await readFile(tree, "utf8")), purpose }, null, 2)}\n`, "utf8");
  const pedir = (role) => roleBrief({ project: data.root, role, id: UNIT });
  const MOTIVO = "Que nadie pierda un fichero por escribir mal una ruta";
  await declarar(`${MOTIVO}.`);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  for (const role of ["developer", "ui-ux"]) {
    const { prompt } = await pedir(role);
    assert.ok(prompt.includes(`Para qué: ${MOTIVO}. Es el motivo, no más alcance`), prompt);
  }
  // Corregirlo con la ronda abierta no cambia el encargo que ya se recibió, y la entrega vale.
  const antes = (await pedir("developer")).prompt;
  await declarar("Otro motivo, escrito con la ronda abierta");
  assert.equal((await pedir("developer")).prompt, antes);
  await entregar(data, 1);
  for (const role of ["auditor", "debugger"]) {
    const brief = await roleBrief({ project: data.root, role, id: UNIT, budget: 1 });
    assert.match(brief.purpose, new RegExp(`^${MOTIVO}\\. Es el motivo, no más alcance`), `${role}: tampoco se recorta`);
  }
  // La ronda siguiente se abre con el de ahora.
  await reprobar(data);
  assert.match((await pedir("developer")).prompt, /Para qué: Otro motivo, escrito con la ronda abierta\. /);
});

for (const [caso, purpose] of [["el propósito es ya el resultado esperado, como en un pedido pequeño", `  ${CODE_UNIT.objective.outcome}. `], ["una initiative vieja no lo declara", undefined]]) {
  test(`PQ1 (1.8.3): si ${caso}, el encargo no lleva la línea ni falla`, async (t) => {
    const { harnessPaths } = await import("#core/paths");
    const { getWorkItem } = await import("#work/work-items");
    const data = await proyecto(); t.after(data.cleanup);
    const tree = join(harnessPaths(data.root).queue, (await getWorkItem(data.root, UNIT)).initiative_id, "initiative.json");
    await writeFile(tree, `${JSON.stringify({ ...JSON.parse(await readFile(tree, "utf8")), purpose }, null, 2)}\n`, "utf8");
    await startCodeRun({ project: data.root, workItemId: UNIT });
    assert.doesNotMatch((await roleBrief({ project: data.root, role: "developer", id: UNIT })).prompt, /Para qué/);
    await entregar(data, 1);
    assert.equal((await roleBrief({ project: data.root, role: "auditor", id: UNIT })).purpose, undefined);
  });
}

test("LB1 (1.8.3): el encargo trae entera la guía que hay, con de quién es la solución, y sin guía no enseña la sección", async (t) => {
  const { codeRunPath } = await import("#execution/code-run");
  const data = await proyecto(); t.after(data.cleanup);
  await startCodeRun({ project: data.root, workItemId: UNIT });
  const file = codeRunPath(data.root, UNIT);
  const con = async (guidance) => {
    const run = JSON.parse(await readFile(file, "utf8"));
    run.unit.implementation_guidance = { required: [], forbidden: [], references: [], ...guidance };
    await writeFile(file, JSON.stringify(run), "utf8");
    const { prompt } = await roleBrief({ project: data.root, role: "developer", id: UNIT });
    return prompt.slice(prompt.indexOf("## Contrato"), prompt.indexOf("## Aceptación"));
  };
  assert.doesNotMatch(await con({}), /Guía de implementación|Obligatorio|Prohibido|Referencias|\(ninguna\)/);
  const LINEAS = { required: ["- Obligatorio: Importes en céntimos: el banco rechaza decimales; Otra trampa", ["Importes en céntimos: el banco rechaza decimales", "Otra trampa"]],
    forbidden: ["- Prohibido: Tocar la caché: la comparte otro servicio", ["Tocar la caché: la comparte otro servicio"]],
    references: ["- Referencias: src/base.mjs", ["src/base.mjs"]] };
  const claves = Object.keys(LINEAS);
  for (let caso = 1; caso < 2 ** claves.length; caso += 1) {
    const puestas = claves.filter((_, bit) => caso & (1 << bit));
    const seccion = await con(Object.fromEntries(puestas.map((clave) => [clave, LINEAS[clave][1]])));
    assert.deepEqual(seccion.slice(seccion.indexOf("## Guía")).trim().split("\n"), ["## Guía de implementación",
      "La solución la decides tú, dentro del contrato y de esto:", ...puestas.map((clave) => LINEAS[clave][0])]);
  }
});
