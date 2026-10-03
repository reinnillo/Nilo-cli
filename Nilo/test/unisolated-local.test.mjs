import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { approveExecutionProposal, createExecutionProposal, executionDoctor, rebindExecutionApproval, runExecutionProposal } from "#execution/execution";
import { authorizeOperation, operationScope } from "#execution/execution-policy";
import { canonicalJson, sha256 } from "#core/json";
import { resolveProject } from "#core/paths";
import { approveConnector, registerConnector } from "#agents/connectors";
import { addAuthorizedWorkItem, addHostLaneUnit } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-unisolated-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Unisolated" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-LOCAL", goal: "Ejecutar una validacion local",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: root, id: "UNIT-LOCAL", owner: "dev", role: "developer", ttlSeconds: 300 });
  return { root, claim, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const localOperation = (overrides = {}) => ({
  executable: "node", requested_executable: "node", args: ["--version"], cwd: ".",
  environment_sha256: "x", network_policy: "deny", network_allowlist: [], environment_allowlist: [],
  execution_class: "local", ...overrides,
});

/** Un grant firmado por una clave del host: la forma de la autoridad externa (broker). */
function signedGrant({ root, claim, operation, candidate = {}, executionClass = "local", extra = {} }) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grant = { id: `${executionClass}-grant`, project: root, work_item_id: "UNIT-LOCAL", owner: claim.owner,
    execution_class: executionClass, operation_hashes: [sha256(operationScope(operation))], candidate_sha256: sha256(candidate),
    not_before: new Date(Date.now() - 1_000).toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), ...extra };
  return { authority: { publicKey }, grant: { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") } };
}

/** Runner que acredita las tres capacidades: el carril aislado, sin autoridad externa. */
function isolatedRunner() {
  return { name: "fixture", enforces_network: true, isolates_credentials: true, confines_workspace: true,
    async run() { const now = new Date().toISOString(); return { exit_code: 0, stdout: "v", stderr: "", started_at: now, finished_at: now, enforcement: { network_enforced: true } }; } };
}

// Desde 8.0.0 el carril local no se firma (S1): ni la firma del propietario ni
// un grant del host lo abren. Sólo el runner aislado o el carril de host que
// declara el contrato de la unit.
test("sin runner ni carril de host, el carril local no se concede, ni con un grant firmado", async (t) => {
  const data = await fixture("cerrado"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null, envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), /RUNNER-PROVISION-REQUIRED/);
  const signed = signedGrant({ root: data.root, claim: data.claim, operation: args.operation, extra: { allow_unisolated_local: true } });
  await assert.rejects(() => authorizeOperation({ ...args, envelope: signed.grant, authority: signed.authority }), /RUNNER-PROVISION-REQUIRED/);
});

// `execution:doctor` prometía un carril local degradado que este gate nunca
// concede. Mientras el gate siga cerrado, el rechazo debe nombrar la causa y las
// dos únicas salidas soportadas, en vez de dejar un código sin destino.
test("el rechazo por falta de autoridad explica la causa y las vías soportadas", async (t) => {
  const data = await fixture("explicado"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null, envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), (error) => {
    assert.match(error.message, /^RUNNER-PROVISION-REQUIRED: no hay runner de aislamiento configurado/);
    assert.match(error.message, /`nilo tools:ensure runner --apply`/);
    assert.match(error.message, /contrato de UNIT-LOCAL: code_unit\.acceptance\.runner: host con host_reason/);
    return true;
  });
});

// #50: se pidió `sensitive` para un comando local que necesitaba Docker real y
// el rechazo no decía que esa clase es para conectores ni cuál era la vía local.
test("sensitive sin conector explica que es para conectores y nombra el carril de host", async (t) => {
  const data = await fixture("sensible"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation({ execution_class: "sensitive", network_policy: "unrestricted" }), runner: null,
    envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), (error) => {
    assert.match(error.message, /^EXECUTION-CONNECTOR-TARGET-REQUIRED/);
    assert.match(error.message, /conector/);
    assert.match(error.message, /code_unit\.acceptance\.runner: host/);
    assert.doesNotMatch(error.message, /owner:sign/);
    return true;
  });
});

test("el rechazo nombra la capacidad exacta que al runner le falta", async (t) => {
  const data = await fixture("capacidad"); t.after(data.cleanup);
  const runner = { name: "docker", enforces_network: true, isolates_credentials: false, confines_workspace: true };
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner, envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), /docker no acredita: isolates_credentials/);
});

test("con el carril de host declarado, la proposal corre en el host sin grant y registra integridad no verificada", async (t) => {
  const data = await fixture("host"); t.after(data.cleanup);
  // Las dos units comparten write_set: la del fixture suelta su claim.
  await releaseClaim({ project: data.root, id: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: data.claim.owner });
  await addHostLaneUnit({ project: data.root, id: "UNIT-HOST", command: "node --version" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HOST", owner: "dev-host", role: "developer", ttlSeconds: 300 });
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-HOST",
    command: "node --version", claimId: claim.claim_id, owner: claim.owner });
  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, apply: true });
  assert.equal(run.authorization.mode, "unit-local-host");
  assert.match(run.authorization.host_reason, /binario real del host/);
  assert.equal(run.authorization.human_authenticated, false);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
});

// El diagnóstico no puede prometer lo que el gate no concede.
test("execution:doctor declara que sin runner verificable no hay carril degradado", async (t) => {
  const data = await fixture("doctor"); t.after(data.cleanup);
  const report = await executionDoctor(data.root);
  assert.equal(report.isolation_verified, false);
  assert.equal(report.runner, null);
  const warnings = report.warnings.join("\n");
  assert.match(warnings, /RUNNER-PROVISION-REQUIRED/);
  assert.match(warnings, /nilo tools:ensure runner --apply/);
  assert.match(warnings, /no existe carril degradado/);
  assert.doesNotMatch(warnings, /se ejecuta localmente/);
});

// La approval hereda el vencimiento de su proposal. Aprobada a destiempo por una
// persona, nacía con segundos de vida y el fallo aparecía recién al ejecutar.
test("una approval que nacería inutilizable se rechaza al aprobarla, no al ejecutarla", async (t) => {
  const data = await fixture("ventana"); t.after(data.cleanup);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev", expiresInSeconds: 60 });
  const fresh = await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "dueño" });
  assert.ok(fresh.expires_in_seconds > 0 && fresh.expires_in_seconds <= 60);

  const near = { ...proposal };
  delete near.path;
  near.expires_at = new Date(Date.now() + 12_000).toISOString();
  const body = { ...near };
  delete body.proposal_sha256;
  near.proposal_sha256 = sha256(body);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(data.root, proposal.path), JSON.stringify(near), "utf8");
  await assert.rejects(
    () => approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "dueño" }),
    /EXECUTION-APPROVAL-WINDOW-TOO-SHORT[\s\S]*--expires-in/,
  );
});

test("reatar conserva la aprobación humana y sólo acepta un claim equivalente vigente", async (t) => {
  const data = await fixture("rebind"); t.after(data.cleanup);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: data.claim.owner });
  const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "dueño", apply: true });
  await releaseClaim({ project: data.root, id: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: data.claim.owner });
  const replacement = await claimWorkItem({ project: data.root, id: "UNIT-LOCAL", owner: "dev-2", role: "developer", ttlSeconds: 300 });
  await assert.rejects(() => rebindExecutionApproval({ project: data.root, proposal: proposal.path, approval: approval.path,
    claimId: replacement.claim_id, owner: replacement.owner, approvedBy: "otra-persona", reason: "rotación legítima", apply: true }), /EXECUTION-REBIND-APPROVER-MISMATCH/);
  const rebound = await rebindExecutionApproval({ project: data.root, proposal: proposal.path, approval: approval.path,
    claimId: replacement.claim_id, owner: replacement.owner, approvedBy: "dueño", reason: "rotación legítima del claim", apply: true });
  assert.equal(rebound.proposal.claim_id, replacement.claim_id);
  assert.equal(rebound.approval.approved_by, "dueño");
  assert.equal(rebound.approval.expires_at, approval.expires_at);
  assert.equal(rebound.transition.previous_proposal_sha256, proposal.proposal_sha256);
  assert.deepEqual(rebound.transition.previous_binding, { claim_id: data.claim.claim_id, owner: "dev", role: "developer" });
  assert.deepEqual(rebound.transition.next_binding, { claim_id: replacement.claim_id, owner: "dev-2", role: "developer" });
  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, approval: approval.path, apply: true, runner: isolatedRunner() });
  assert.equal(run.result.exit_code, 0);
});

// El runner que el proyecto declara se resuelve dentro de `runExecutionProposal`
// y no en cada llamante: `code:run:audit` y `execution:run` no lo pasaban, así
// que un proyecto con aislamiento configurado y verificado moría igualmente en
// EXTERNAL-AUTHORITY-REQUIRED.
test("una ejecución resuelve sola el runner que el proyecto habilitó", async (t) => {
  const data = await fixture("runner-configurado"); t.after(data.cleanup);
  const digest = "b".repeat(64);
  const configPath = join(data.root, ".Nilo", "config.json");
  const { readFile, writeFile } = await import("node:fs/promises");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${digest}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  const calls = [];
  const invoke = async (executable, args) => {
    calls.push({ executable, args });
    const now = new Date().toISOString();
    return args[0] === "image"
      ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "v20.0.0", stderr: "", started_at: now, finished_at: now };
  };

  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, apply: true,
    runnerOptions: { invoke } });

  // Sin grant firmado y sin flag: el aislamiento configurado es lo que autoriza.
  assert.equal(run.authorization.mode, "unit-local-isolated");
  assert.equal(run.authorization.network_enforced, true);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.runner, "docker");
  // La operación corrió dentro del contenedor, no en el host.
  assert.ok(calls.some((call) => call.args.includes("--network") && call.args.includes("none")));
});

// Un `runner` explícito sigue mandando sobre el configurado; si no, no habría
// forma de ejercitar el carril sin aislamiento en un proyecto que lo habilitó.
test("un runner explícito manda sobre el que el proyecto declara", async (t) => {
  const data = await fixture("runner-explicito"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const { readFile, writeFile } = await import("node:fs/promises");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"c".repeat(64)}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  await assert.rejects(
    () => runExecutionProposal({ project: data.root, proposal: proposal.path, apply: true, runner: null }),
    /RUNNER-PROVISION-REQUIRED/,
  );
});

// El grant que queda es el del broker externo de las clases con conector: se
// liga a la operación exacta, y cualquier deriva lo invalida.
test("cualquier deriva del binario, argumentos o scope invalida el grant del broker", async (t) => {
  const data = await fixture("drift"); t.after(data.cleanup);
  await mkdir(join(data.root, "src"));
  const descriptor = join(data.root, "connector.json");
  await writeFile(descriptor, JSON.stringify({ id: "fixture.connector", version: "1.0.0", operations: [{ id: "read-events", type: "read", requires_human_approval: false }],
    endpoints: ["https://example.invalid"], permissions: ["events:read"], secret_names: [] }));
  await registerConnector({ project: data.root, source: descriptor });
  await approveConnector({ project: data.root, id: "fixture.connector", approvedBy: "owner", expiresInSeconds: 3600, apply: true });
  const operational = (overrides = {}) => localOperation({ execution_class: "operational", connector_id: "fixture.connector",
    operation_id: "read-events", target: "https://example.invalid", ...overrides });
  const signed = signedGrant({ root: data.root, claim: data.claim, operation: operational(), executionClass: "operational" });
  const base = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    runner: isolatedRunner(), envelope: signed.grant, authority: signed.authority, candidate: {} };
  assert.equal((await authorizeOperation({ ...base, operation: operational() })).mode, "operational");
  for (const operationDrift of [operational({ args: ["--help"] }), operational({ cwd: "src" }), operational({ requested_executable: "other" })]) {
    await assert.rejects(() => authorizeOperation({ ...base, operation: operationDrift }), /GRANT-OPERATION-MISMATCH/);
  }
});


// Una aprobación dice qué candidato cubre. Un fichero que la unit nunca declaró
// suyo no formaba parte de esa promesa, y sin embargo la invalidaba: el
// propietario volvía a aprobar lo mismo por un cambio ajeno.
test("un fichero ajeno a la unit no invalida la aprobación; uno de la unit sí", async (t) => {
  const data = await fixture("vinculacion-acotada"); t.after(data.cleanup);
  const correr = async (proposal) => {
    const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path,
      approvedBy: "owner", apply: true });
    return runExecutionProposal({ project: data.root, proposal: proposal.path,
      approval: approval.path ?? approval.approval?.path, apply: true, runner: isolatedRunner() });
  };

  const primera = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  assert.deepEqual(primera.candidate.working_tree_scope, ["src/**"]);

  // Ajeno a la unit: una nota del propietario que aparece entre aprobar y ejecutar.
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio\n", "utf8");
  const run = await correr(primera);
  assert.equal(run.result.exit_code, 0);

  // Dentro de la superficie declarada la vinculación sigue siendo estricta, y
  // el rechazo nombra la ruta en vez de decir sólo "el working tree cambió".
  const segunda = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  await mkdir(join(data.root, "src"), { recursive: true });
  await writeFile(join(data.root, "src", "tocado.mjs"), "export const x = 1;\n", "utf8");
  await assert.rejects(() => correr(segunda), /working tree cambió: cambió sin commitear src\/tocado\.mjs/);
});
