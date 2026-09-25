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
import { createDelegation, startAgentSession } from "#agents/agents";
import { auditRound, developerBrief, readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { approveQualityExecution } from "#execution/execution";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { createAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { projectForAgent } from "#cli/agent-output";
import { readGuide } from "#agents/guides";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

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
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"f".repeat(64)}`;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit que llega a DONE con salida compacta", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CHECK], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" });
  git(root, ["init"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const nilo = (root, args, env = {}) => execFileSync(process.execPath, [CLI, ...args, "--project", root],
  { encoding: "utf8", env: { ...process.env, NILO_AGENT: "", ...env } });

const runner = () => ({ enforces_network: true, isolates_credentials: true, confines_workspace: true,
  run: async () => { const now = new Date().toISOString();
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now, enforcement: { network_enforced: true } }; } });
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
  nilo(data.root, ["session:start", "--provider", "claude", "--session-id", "S-TAMANO", "--supports-subagents", "--work-item-id", UNIT]);
  const delegar = (agent, env) => nilo(data.root, ["delegation:add", "--session-id", "S-TAMANO", "--id", UNIT, "--role", "developer",
    "--agent-id", agent, "--objective", "Implementar la unit de código de la prueba", "--skill-decision", "none",
    "--skill-reason", "La unit no necesita capacidades adicionales"], env);
  const completa = delegar("dev-completo");
  const compacta = delegar("dev-compacto", { NILO_AGENT: "1" });
  const ahorroDelegacion = 1 - Buffer.byteLength(compacta) / Buffer.byteLength(completa);
  assert.ok(ahorroDelegacion >= 0.6, `delegation:add sólo baja ${Math.round(ahorroDelegacion * 100)}%`);
  const proyectada = JSON.parse(compacta);
  assert.ok(proyectada.delegation_id);
  assert.equal(proyectada.launch_contract.code, "LAUNCH-AGENT-EXACT-MODEL");
  assert.equal(proyectada.launch_contract.arguments.model, JSON.parse(completa).launch_contract.arguments.model);
  assert.equal(proyectada.launch_contract.instruction, undefined, "el texto fijo pasa a un código estable");
  const entera = JSON.parse(completa);
  assert.equal(proyectada.launch_prompt, entera.launch_prompt.replaceAll("dev-completo", "dev-compacto")
    .replace(entera.delegation_id, proyectada.delegation_id), "la instrucción del subagente sobrevive a la proyección");
  assert.match(proyectada.launch_prompt, new RegExp(`^Eres el developer de la unit ${UNIT}\\. .*nilo brief --role developer --id ${UNIT}`));
  assert.match(proyectada.ref, /^\.Nilo\/runtime\/agents\/delegations\/.+\.json$/);
  assert.ok(await readFile(join(data.root, proyectada.ref), "utf8"), "ref apunta al documento completo");

  const claim = await claimWorkItem({ project: data.root, id: UNIT, owner: "dev-compacto", role: "developer", ttlSeconds: 900 });
  await startCodeRun({ project: data.root, workItemId: UNIT });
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
  const compact = (command, value) => projectForAgent(command, value);
  const session = compact("session:start", await startAgentSession({ project: root, provider: "claude", sessionId: "S-CICLO",
    supportsSubagents: true, workItemId: UNIT }));
  assert.ok(session.session_id);
  const seen = {};
  const delegate = async (role, agentId) => {
    const delegation = compact("delegation:add", await createDelegation({ project: root, sessionId: session.session_id, id: UNIT,
      role, agentId, objective: `Trabajar la unit como ${role} en la prueba`, skillDecision: { mode: "none", reason: "Sin capacidades extra." } }));
    return delegation.delegation_id;
  };
  const trail = [];
  const guides = new Set();
  for (let step = 0; step < 30; step += 1) {
    if ((await getWorkItem(root, UNIT)).item.status === "DONE") break;
    const payload = compact("next", await nextAction({ project: root }));
    assert.ok(!payload.next.owner_decision, `next pidió una decisión del propietario: ${payload.next.command}`);
    const { name, flags } = flagsOf(payload.next.command);
    trail.push(name);
    // Siguiendo sólo next y las guías que nombra (X2): cada una tiene que poder leerse.
    if (payload.next.guide) {
      guides.add(payload.next.guide);
      assert.ok((await readGuide({ project: root, topic: payload.next.guide })).content.length > 100);
    }
    if (name === "delegation:add") {
      // El claim de un rol delegado lo toma su subagente, así que next delega primero (#61).
      assert.equal(flags["session-id"], session.session_id, "next nombra la sesión que ya existe");
      seen.delegation = await delegate(flags.role, flags["agent-id"] === "ID" ? `${flags.role}-agente` : flags["agent-id"]);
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
    } else if (name === "code:run:audit") {
      const run = compact(name, await auditRound({ project: root, id: flags.id, agentId: seen.claim.owner, claimId: seen.claim.claim_id,
        delegationId: seen.delegation, checkResults: [PASS], runCommand: ejecuta }));
      assert.equal(run.last_round.audit.result, "PASS");
    } else if (name === "audit:create") {
      if (git(root, ["status", "--porcelain", "--", "src"])) { git(root, ["add", "src"]); git(root, ["commit", "-m", "candidato"]); }
      const plan = compact("quality:plan", await buildQualityPlan({ project: root, id: flags.id, base: data.base }));
      const planPath = plan.path.slice(root.length + 1).replaceAll("\\", "/");
      const approval = compact("quality:approve", await approveQualityExecution({ project: root, qualityPlan: planPath,
        approvedBy: "propietario", allowUnrestrictedNetwork: true, apply: true, claimId: seen.claim.claim_id, owner: seen.claim.owner }));
      const runId = `certificado-${Date.now()}`;
      const report = compact("quality:run", await executeQualityPlan({ project: root, qualityPlan: planPath, role: "auditor", runId,
        executionApproval: approval.path, executionRunner: runner(), claimId: seen.claim.claim_id, owner: seen.claim.owner }));
      assert.ok(report.path);
      await createAuditReceipt({ project: root, id: flags.id, auditorAgent: flags["auditor-agent"], verdict: "PASS", runId, qualityPlan: planPath });
    } else if (name === "close:prepare") {
      const prepared = compact(name, await prepareClose({ project: root, id: flags.id, claimId: seen.claim.claim_id, owner: flags.owner,
        auditReceipt: typeof flags["audit-receipt"] === "string" ? flags["audit-receipt"] : null }));
      const closed = compact("close", await closeProject({ project: root, proposal: prepared.path.slice(root.length + 1).replaceAll("\\", "/"), apply: true }));
      assert.equal(closed.applied, true);
    } else {
      throw new Error(`el conductor no sabe ejecutar ${name} (${trail.join(" → ")})`);
    }
  }
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE", `no llegó a DONE: ${trail.join(" → ")}`);
  assert.ok((await readCodeRun(root, UNIT)).state === "COMPLETED");
  assert.ok(guides.has("claim-handoff") && guides.has("certification") && guides.has("delegation-launch"), `guías nombradas: ${[...guides].join(", ")}`);
  for (const paso of ["code:run:develop", "code:run:audit", "audit:create", "close:prepare"]) {
    assert.ok(trail.includes(paso), `el recorrido no pasó por ${paso}: ${trail.join(" → ")}`);
  }
});

// El carril con aprobación humana no aparece en el recorrido con runner
// aislado: su proyección se comprueba sobre la forma que devuelve execution.
test("execution:plan conserva la ruta de la propuesta y la aprobación permanente que la cubre", () => {
  const proposal = projectForAgent("execution:plan", { schema_version: "1.0.0", proposal_id: "p-1", path: ".Nilo/runtime/execution/proposals/p-1.json",
    work_item_id: UNIT, claim_id: "c-1", command: "node --version", network: "deny", expires_at: "2026-09-23T00:00:00.000Z",
    environment: { PATH: "x" }, argv: ["node", "--version"], standing_approval: { rule_id: "pg", approved_by: "policy:pg@abc", approval: ".Nilo/runtime/execution/approvals/a-1.json" } });
  assert.equal(proposal.path, ".Nilo/runtime/execution/proposals/p-1.json");
  assert.equal(proposal.standing_approval.approval, ".Nilo/runtime/execution/approvals/a-1.json");
  assert.equal(proposal.environment, undefined);
  const approval = projectForAgent("execution:approve", { applied: true, approval_id: "a-2", status: "APPROVED", path: "a-2.json", approved_by: "x", policy: { long: "texto" } });
  assert.deepEqual(approval, { applied: true, approval_id: "a-2", status: "APPROVED", path: "a-2.json" });
  const run = projectForAgent("execution:run", { exit_code: 0, stdout: "v22", stderr: "", stdout_trust: "UNTRUSTED", proposal: { enorme: true } });
  assert.equal(run.stdout, "v22");
  assert.equal(run.proposal, undefined);
});
