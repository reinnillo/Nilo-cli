import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { declareSubagentCapability, startAgentSession } from "#agents/agents";
import { createDelegation } from "./support/simulated-delegation.mjs";
import { acceptBlock, auditBlock } from "#execution/block-audit";
import { claimBlock } from "#work/claims";
import { developerBrief, readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { agentProjection } from "#cli/agent-output";
import { readGuide } from "#agents/guides";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, withClosedSibling } from "./support/planning.mjs";
import "./support/without-agents.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-agent-output-${process.pid}`);

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const UNIT = "UNIT-COMPACTA";
const CHECK = "La suite termina en verde";
const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version" },
});
const PASS = { check: CHECK, status: "PASS", expected: "la suite del helper termina con exit 0",
  observed: "node --version devolvió la versión y exit 0", evidence: "salida del runner de prueba: exit 0" };

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function proyecto(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-agent-output-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Salida compacta" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit que llega a DONE con salida compacta", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CHECK], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" });
  await withClosedSibling(root, UNIT);
  git(root, ["init"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const nilo = (root, args, env = {}) => execFileSync(process.execPath, [CLI, ...args, "--project", root],
  { encoding: "utf8", env: { ...process.env, NILO_AGENT: "", ...env } });

const ejecuta = async () => ({ exit_code: 0, stdout: "ok", stderr: "", started_at: new Date().toISOString(),
  finished_at: new Date().toISOString(), enforcement: null });

function flagsOf(command) {
  const tokens = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  const [, name, ...rest] = tokens;
  const flags = {};
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index].replace(/^--/, "");
    flags[key] = rest[index + 1] !== undefined && !rest[index + 1].startsWith("--") ? rest[++index] : true;
  }
  return { name, flags };
}

test("sin modo agente la salida no cambia, y --full anula NILO_AGENT", async (t) => {
  const data = await proyecto("humana"); t.after(data.cleanup);
  const humana = nilo(data.root, ["session:list"]);
  assert.equal(humana, `${JSON.stringify(JSON.parse(humana), null, 2)}\n`, "la salida para humanos sigue con sangría");
  assert.equal(nilo(data.root, ["session:list", "--full"], { NILO_AGENT: "1" }), humana);
  const agente = nilo(data.root, ["session:list"], { NILO_AGENT: "1" });
  assert.equal(agente.trim().split("\n").length, 1, "en modo agente, JSON de una línea");
  assert.deepEqual(JSON.parse(agente), JSON.parse(humana), "un comando sin proyección conserva todo su contenido");
});

test("delegation:add y code:run:show adelgazan en modo agente lo que la prueba exige", async (t) => {
  const data = await proyecto("tamano"); t.after(data.cleanup);
  // La sesión la abre el hook de SessionStart (S1, 14.0.0).
  execFileSync(process.execPath, [CLI, "session:hook", "--host", "claude", "--project", data.root],
    { encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "S-TAMANO" }) });
  // El orchestrator declara lo que comprobó del host (C2, 21.0.0): abrir la sesión no lo prueba.
  nilo(data.root, ["session:capability", "--session-id", "S-TAMANO", "--state", "reported_available", "--runtime", "claude-code",
    "--evidence", "Host simulado en la prueba"]);
  const delegar = (agent, env) => nilo(data.root, ["delegation:add", "--session-id", "S-TAMANO", "--id", UNIT, "--role", "developer",
    "--agent-id", agent, "--objective", "Implementar la unit de código de la prueba"], env);
  const completa = delegar("dev-completo");
  // Una preparación sin resolver bloquea otra: el host simulado no la lanzó.
  nilo(data.root, ["delegation:complete", "--delegation-id", JSON.parse(completa).delegation_id, "--outcome", "BLOCKED", "--evidence", "No se lanzó"]);
  const compacta = delegar("dev-compacto", { NILO_AGENT: "1" });
  // Hasta 13.x se medía la proporción frente a la salida completa, que llevaba el
  // launch_contract con su texto; en 14.0.0 (S3) la completa adelgazó y la
  // proporción dejó de medir la proyección. Se mide lo que ella decide: qué deja
  // fuera y el techo absoluto, el mismo de context-budget (delegation:add:compact).
  assert.ok(Buffer.byteLength(compacta) <= 1_100, `delegation:add compacta mide ${Buffer.byteLength(compacta)} bytes`);
  assert.ok(Buffer.byteLength(compacta) < Buffer.byteLength(completa));
  const proyectada = JSON.parse(compacta);
  for (const key of ["role_profile", "read_set", "write_set", "objective", "routing", "dispatched_at"]) {
    assert.equal(proyectada[key], undefined, `la compacta no repite ${key}`);
  }
  assert.ok(proyectada.delegation_id);
  // La llamada completa de la superficie declarada (C2, 21.0.0), el modelo y el esfuerzo; sin contrato que interpretar.
  const entera = JSON.parse(completa);
  assert.ok(entera.code_run, "delegarla abrió su ciclo (VF3, 1.7.0)");
  const propia = (text) => text.replaceAll("dev-completo", "dev-compacto").replace(entera.delegation_id, proyectada.delegation_id);
  assert.equal(proyectada.status, "PREPARED", "preparada: aún no prueba que el host creó el agente");
  assert.deepEqual(proyectada.launch, { ...entera.launch, arguments: { ...entera.launch.arguments, prompt: propia(entera.launch.arguments.prompt) } });
  assert.equal(proyectada.launch.tool, "Agent");
  assert.deepEqual([proyectada.model, proyectada.effort], [entera.model, entera.effort]);
  assert.equal(proyectada.launch_contract, undefined);
  // La instrucción del subagente sobrevive a la proyección una sola vez: es el prompt de la llamada.
  assert.equal(entera.launch.arguments.prompt, entera.launch_prompt);
  assert.equal(proyectada.launch_prompt, undefined, "no repite el prompt que ya lleva launch");
  assert.match(proyectada.launch.arguments.prompt, new RegExp(`^Eres el developer de la unit ${UNIT}\\. .*nilo brief --role developer --id ${UNIT}`));
  assert.match(proyectada.ref, /^\.Nilo\/runtime\/agents\/delegations\/.+\.json$/);
  assert.ok(await readFile(join(data.root, proyectada.ref), "utf8"), "ref apunta al documento completo");

  // Recibida la respuesta del host, se registra su id: sólo entonces la delegación puede actuar.
  const iniciada = JSON.parse(nilo(data.root, ["delegation:started", "--delegation-id", proyectada.delegation_id, "--session-id", "S-TAMANO",
    "--runtime-agent-id", "agente-host-1"], { NILO_AGENT: "1" }));
  assert.deepEqual([iniciada.status, iniciada.runtime_agent_id, iniciada.launch_prompt], ["DISPATCHED", "agente-host-1", undefined]);
  const claim =await claimWorkItem({ project: data.root, id: UNIT, owner: "dev-compacto", role: "developer", ttlSeconds: 900 });
  await writeFile(join(data.root, "src", "feature.mjs"), "export const feature = 1;\n", "utf8");
  await recordDeveloperRound({ project: data.root, id: UNIT, agentId: "dev-compacto", claimId: claim.claim_id,
    delegationId: proyectada.delegation_id, response: { summary: "Implementado el helper en src/feature.mjs",
      files_changed: ["src/feature.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  const show = nilo(data.root, ["code:run:show", "--id", UNIT]);
  const showCompacto = nilo(data.root, ["code:run:show", "--id", UNIT], { NILO_AGENT: "1" });
  const ahorroShow = 1 - Buffer.byteLength(showCompacto) / Buffer.byteLength(show);
  assert.ok(ahorroShow >= 0.7, `code:run:show sólo baja ${Math.round(ahorroShow * 100)}%`);
  const run = JSON.parse(showCompacto);
  assert.equal(run.state, "AUDITING");
  assert.deepEqual(run.last_round.developer.changed_paths, ["src/feature.mjs"]);
  assert.equal(run.ref, `.Nilo/runtime/code-runs/${UNIT}.json`);
});

/**
 * La prueba que importa: el ciclo completo llega a DONE usando, de cada
 * comando, sólo su salida compacta. Si la proyección perdiera un campo que un
 * comando posterior consume, el conductor no tendría de dónde sacarlo.
 */
test("el ciclo completo llega a DONE usando sólo la salida compacta", async (t) => {
  const data = await proyecto("ciclo"); t.after(data.cleanup);
  const root = data.root;
  const commands = ["delegation:add", "next", "claim", "code:run:start", "code:run:brief", "code:run:develop", "code:block:audit", "code:block:accept"];
  const projections = new Map(await Promise.all(commands.map(async (command) => [command, await agentProjection(command)])));
  const compact = (command, value) => projections.get(command)(value);
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "S-CICLO", workItemId: UNIT });
  assert.ok(session.session_id);
  const seen = {};
  const delegate = async (role, agentId, block = undefined) => {
    const delegation = compact("delegation:add", await createDelegation({ project: root, sessionId: session.session_id, ...(block ? { block } : { id: UNIT }),
      role, agentId, objective: `Trabajar la unit como ${role} en la prueba` }));
    return delegation.delegation_id;
  };
  const trail = [];
  const guides = new Set();
  for (let step = 0; step < 30; step += 1) {
    if ((await getWorkItem(root, UNIT)).item.status === "DONE") break;
    const payload = compact("next", await nextAction({ project: root, sessionId: session.session_id }));
    assert.ok(!payload.next.owner_decision, `next pidió una decisión del propietario: ${payload.next.command}`);
    const { name, flags } = flagsOf(payload.next.command);
    trail.push(name);
    // Siguiendo sólo next y las guías que nombra (X2): cada una tiene que poder leerse.
    if (payload.next.guide) {
      guides.add(payload.next.guide);
      assert.ok((await readGuide({ project: root, topic: payload.next.guide })).content.length > 100);
    }
    if (name === "session:capability") {
      // La sesión empieza con la capacidad desconocida: el orchestrator declara lo que comprobó del host (C2, 21.0.0).
      assert.equal(flags["session-id"], session.session_id);
      await declareSubagentCapability({ project: root, sessionId: flags["session-id"], state: "reported_available", runtime: "claude-code",
        evidence: ["Host simulado en la prueba"] });
      seen.capability = true;
    } else if (name === "delegation:add") {
      // El claim de un rol delegado lo toma su subagente, así que next delega primero (#61).
      assert.equal(flags["session-id"], session.session_id, "next nombra la sesión que ya existe");
      seen.delegation = await delegate(flags.role, flags["agent-id"] === "ID" ? `${flags.role}-agente` : flags["agent-id"], flags.block);
    } else if (name === "claim" && flags.block) {
      // El auditor de código toma el bloque de la unit (U1, 9.0.0).
      seen.claim = compact("claim", await claimBlock({ project: root, block: flags.block, owner: flags.owner, role: flags.role, ttlSeconds: 900 }));
      assert.ok(seen.claim.claim_id && seen.claim.owner);
    } else if (name === "claim") {
      const role = flags.role === "ROLE" ? "developer" : flags.role;
      const owner = flags.owner === "OWNER" ? `${role}-agente` : flags.owner;
      seen.claim = compact("claim", await claimWorkItem({ project: root, id: flags.id, owner, role, ttlSeconds: 900 }));
      assert.ok(seen.claim.claim_id && seen.claim.owner);
    } else if (name === "release") {
      await releaseClaim({ project: root, id: flags.id, claimId: seen.claim.claim_id, owner: seen.claim.owner });
    } else if (name === "code:run:start") {
      assert.equal(compact(name, await startCodeRun({ project: root, workItemId: flags.id })).state, "DEVELOPING");
    } else if (name === "code:run:develop") {
      const brief = compact("code:run:brief", await developerBrief({ project: root, id: flags.id }));
      assert.match(brief.prompt, /## Salida requerida/);
      await writeFile(join(root, "src", "feature.mjs"), "export const feature = 1;\n", "utf8");
      const run = compact(name, await recordDeveloperRound({ project: root, id: flags.id, agentId: seen.claim.owner,
        claimId: seen.claim.claim_id, delegationId: seen.delegation, response: { summary: "Implementado el helper en src/feature.mjs",
          files_changed: ["src/feature.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } }));
      assert.equal(run.state, "AUDITING");
    } else if (name === "code:block:audit") {
      const audit = compact(name, await auditBlock({ project: root, block: flags.block, agentId: seen.claim.owner, claimId: seen.claim.claim_id,
        delegationId: seen.delegation, checkResults: [{ unit: UNIT, ...PASS }], runCommand: ejecuta }));
      assert.equal(audit.verdict, "PASS");
    } else if (name === "code:block:accept") {
      // Sin riesgo alto lo cierra la sesión con su aceptación (A1, 20.0.0).
      const accepted = compact(name, await acceptBlock({ project: root, block: flags.block, sessionId: flags["session-id"], runCommand: ejecuta }));
      assert.equal(accepted.verdict, "PASS");
    } else {
      throw new Error(`el conductor no sabe ejecutar ${name} (${trail.join(" → ")})`);
    }
  }
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE", `no llegó a DONE: ${trail.join(" → ")}`);
  assert.ok((await readCodeRun(root, UNIT)).state === "COMPLETED");
  // Sin riesgo alto no hay auditor (A1, 20.0.0): la guía de auditar no hace falta.
  assert.ok(guides.has("claim-handoff") && guides.has("delegation-launch") && !guides.has("audit"), `guías nombradas: ${[...guides].join(", ")}`);
  for (const paso of ["session:capability", "code:run:develop", "code:block:accept"]) {
    assert.ok(trail.includes(paso), `el recorrido no pasó por ${paso}: ${trail.join(" → ")}`);
  }
});
