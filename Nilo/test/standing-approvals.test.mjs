import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { createExecutionProposal, runExecutionProposal } from "#execution/execution";
import { provisionPostgres } from "#execution/postgres-service";
import { loadOwnerProfile, matchStandingApproval, setOwnerProfile } from "#governance/owner-profile";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const DIGEST = "a".repeat(64);
const REGLA_PG = { id: "pruebas-postgres", execution_class: "local", network: "allowlist", network_allowlist: ["postgres:5432"],
  max_risk: "medium", commands: "acceptance", reason: "La aceptación de integración usa el PostgreSQL efímero del broker." };

/** Proyecto con Docker declarado y respondido por un doble: el aislamiento lo calcula Nilo de la invocación. */
async function fixture(name, { risk = "medium" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-standing-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Standing" }));
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${DIGEST}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-PG", goal: "Integración contra PostgreSQL efímero",
    risk, readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: root, id: "UNIT-PG", owner: "dev", role: "developer", ttlSeconds: 600 });
  const docker = async () => ({ exit_code: 0, stdout: "", stderr: "" });
  const lease = await provisionPostgres({ project: root, id: "UNIT-PG", claimId: claim.claim_id, owner: "dev", apply: true, runner: docker });
  const calls = [];
  const invoke = async (executable, args) => {
    calls.push(args);
    const now = new Date().toISOString();
    return args[0] === "image" ? { exit_code: 0, stdout: `sha256:${DIGEST}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "v20.0.0", stderr: "", started_at: now, finished_at: now };
  };
  const proposal = (command = "node --version") => createExecutionProposal({ project: root, workItemId: "UNIT-PG", command,
    claimId: claim.claim_id, owner: "dev", networkPolicy: "allowlist", networkAllowlist: ["postgres:5432"], testServiceLeaseId: lease.service_id });
  return { root, parent, claim, lease, proposal, runnerOptions: { invoke }, calls, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function declararRegla(root, rule = REGLA_PG) {
  await setOwnerProfile({ project: root, scope: "user", field: "id", value: "alex", apply: true });
  await setOwnerProfile({ project: root, scope: "project", field: "owner", value: "alex", apply: true });
  await setOwnerProfile({ project: root, scope: "project", field: "standing_approvals", value: JSON.stringify([rule]), apply: true });
}

test("una regla que declare release, sensitive, unrestricted o riesgo crítico se rechaza al escribirla", async (t) => {
  const data = await fixture("rechazos"); t.after(data.cleanup);
  const escribir = (rule) => setOwnerProfile({ project: data.root, scope: "project", field: "standing_approvals", value: JSON.stringify([rule]), apply: true });
  await assert.rejects(escribir({ ...REGLA_PG, execution_class: "release" }), /OWNER-STANDING-APPROVAL-FORBIDDEN: .*execution_class "release"/);
  await assert.rejects(escribir({ ...REGLA_PG, execution_class: "sensitive" }), /OWNER-STANDING-APPROVAL-FORBIDDEN/);
  await assert.rejects(escribir({ ...REGLA_PG, network: "unrestricted", network_allowlist: [] }), /OWNER-STANDING-APPROVAL-FORBIDDEN: .*unrestricted/);
  await assert.rejects(escribir({ ...REGLA_PG, max_risk: "critical" }), /OWNER-STANDING-APPROVAL-FORBIDDEN: .*max_risk/);
  await assert.rejects(escribir({ ...REGLA_PG, network_allowlist: ["*:5432"] }), /OWNER-STANDING-APPROVAL-INVALID: .*sin comodines/);
  await assert.rejects(escribir({ ...REGLA_PG, environment_allowlist: ["PG*"] }), /OWNER-STANDING-APPROVAL-INVALID/);
  await assert.rejects(escribir({ ...REGLA_PG, extra: true }), /OWNER-STANDING-APPROVAL-INVALID: .*extra no existe/);
  assert.deepEqual((await loadOwnerProfile(data.root)).effective.standing_approvals, []);
});

test("una operación con lease PostgreSQL que encaja con una regla se ejecuta sin aprobación manual y el recibo nombra la regla", async (t) => {
  const data = await fixture("encaja"); t.after(data.cleanup);
  await declararRegla(data.root);
  const proposal = await data.proposal();
  assert.equal(proposal.standing_approval.rule_id, "pruebas-postgres");
  assert.match(proposal.standing_approval.approved_by, /^policy:pruebas-postgres@[a-f0-9]{12}$/);

  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, approval: proposal.standing_approval.approval,
    apply: true, runnerOptions: data.runnerOptions });
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.authorization.mode, "unit-local-isolated");
  assert.equal(run.authorization.network, "test-service");
  assert.equal(run.approver.source, "standing-approval");
  assert.equal(run.approver.rule_id, "pruebas-postgres");
  // Sólo la red interna del lease, nunca red general.
  const ejecucion = data.calls.find((args) => args[0] === "run");
  assert.equal(ejecucion[ejecucion.indexOf("--network") + 1], data.lease.network);
});

test("una operación que no encaja pide aprobación como hoy", async (t) => {
  const data = await fixture("no-encaja"); t.after(data.cleanup);
  await declararRegla(data.root);
  // Otro comando que no es la aceptación de la unit.
  assert.equal((await data.proposal("node --help")).standing_approval, undefined);
  // Sin aprobación, el lease no concede la red: ni el carril efímero entra.
  const sinAprobar = await data.proposal("node --help");
  // El runner aísla: lo que falta es la aprobación de la red del servicio de prueba, y el rechazo lo dice.
  await assert.rejects(runExecutionProposal({ project: data.root, proposal: sinAprobar.path, apply: true, runnerOptions: data.runnerOptions }),
    /LOCAL-OPERATION-NOT-CONTAINED: la operación pide red allowlist.*se concede al aprobar la operación/);

  // Una unit de riesgo mayor que el de la regla tampoco encaja.
  const alto = await fixture("riesgo-alto", { risk: "high" }); t.after(alto.cleanup);
  await declararRegla(alto.root);
  assert.equal((await alto.proposal()).standing_approval, undefined);
});

test("con el perfil en deriva la regla no aplica", async (t) => {
  const data = await fixture("deriva"); t.after(data.cleanup);
  await declararRegla(data.root);
  const path = join(data.root, ".Nilo", "OWNER.md");
  await writeFile(path, (await readFile(path, "utf8")).replace('"max_risk": "medium"', '"max_risk": "high"'), "utf8");
  const profile = await loadOwnerProfile(data.root);
  assert.equal(profile.standing_approvals_active, false);
  assert.equal(matchStandingApproval(profile, { operation: { execution_class: "local", network_policy: "allowlist",
    network_allowlist: ["postgres:5432"], environment_allowlist: [] }, item: { risk: "medium" }, commandKind: "acceptance" }), null);
  assert.equal((await data.proposal()).standing_approval, undefined);
});

test("una regla cubre sólo la clase de comando que nombra: aceptación o validación declarada", async (t) => {
  const data = await fixture("clases"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [{ id: "integracion", category: "integration", scope: ".", command: "node -p 1" }];
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  // La regla de aceptación no cubre una validación declarada...
  await declararRegla(data.root);
  assert.equal((await data.proposal("node -p 1")).standing_approval, undefined);
  // ...y una regla de validaciones sí.
  await setOwnerProfile({ project: data.root, scope: "project", field: "standing_approvals",
    value: JSON.stringify([{ ...REGLA_PG, id: "validaciones-pg", commands: "required-validations" }]), apply: true });
  assert.equal((await data.proposal("node -p 1")).standing_approval.rule_id, "validaciones-pg");
  assert.equal((await data.proposal()).standing_approval, undefined, "ni la de validaciones cubre la aceptación");
});
