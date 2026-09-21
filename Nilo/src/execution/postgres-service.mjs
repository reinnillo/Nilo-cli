import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { requireExecutionClaim } from "#work/claims";

function invoke(executable, args, cwd) {
  return new Promise((done) => {
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true }); let stdout = ""; let stderr = "";
    child.stdout?.on("data", (value) => { stdout += value; }); child.stderr?.on("data", (value) => { stderr += value; });
    child.on("error", (error) => done({ exit_code: -1, stdout, stderr: error.message }));
    child.on("close", (code) => done({ exit_code: code ?? -1, stdout, stderr }));
  });
}

function paths(root) { const base = join(harnessPaths(root).runtime, "test-services"); return { base, leases: join(base, "leases") }; }
function fail(result, code) { if (result.exit_code !== 0) throw new Error(`${code}: ${result.stderr.trim() || result.stdout.trim() || "docker rechazó la operación"}`); }
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitUntilReady(root, container, attempts = 30, runner = invoke) {
  for (let index = 0; index < attempts; index += 1) {
    const ready = await runner("docker", ["exec", container, "pg_isready", "-U", "nilo", "-d", "nilo_test"], root);
    if (ready.exit_code === 0) return;
    await delay(1_000);
  }
  throw new Error("TEST-SERVICE-POSTGRES-NOT-READY");
}

/** Broker propio: Docker sólo se invoca desde el host; el runner recibe un lease, nunca el socket. */
export async function provisionPostgres({ project = ".", id, claimId, owner, image = "postgres:16-alpine", ttlSeconds = 900, apply = false, runner = invoke } = {}) {
  if (!apply) throw new Error("TEST-SERVICE-APPLY-REQUIRED");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 3600) throw new Error("TEST-SERVICE-TTL-INVALID");
  const root = await resolveProject(project); await requireExecutionClaim(root, id, { claimId, owner });
  const serviceId = randomUUID(); const network = `nilo-test-${serviceId.replaceAll("-", "").slice(0, 20)}`; const container = `${network}-postgres`;
  const password = randomBytes(24).toString("base64url"); const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  fail(await runner("docker", ["network", "create", "--internal", network], root), "TEST-SERVICE-NETWORK-CREATE-FAILED");
  const created = await runner("docker", ["run", "-d", "--rm", "--name", container, "--network", network, "--network-alias", "postgres",
    "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m", "--tmpfs", "/var/run/postgresql:rw,noexec,nosuid,size=16m",
    "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,size=256m",
    "-e", "POSTGRES_USER=nilo", "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=nilo_test", image], root);
  if (created.exit_code !== 0) { await runner("docker", ["network", "rm", network], root); fail(created, "TEST-SERVICE-CONTAINER-CREATE-FAILED"); }
  try { await waitUntilReady(root, container, 30, runner); } catch (error) {
    await runner("docker", ["rm", "-f", container], root); await runner("docker", ["network", "rm", network], root); throw error;
  }
  const value = { schema_version: "1.0.0", id: serviceId, kind: "postgres", work_item_id: id, claim_id: claimId, owner, network, container,
    host: "postgres", port: 5432, expires_at: expiresAt, credentials: { PGUSER: "nilo", PGPASSWORD: password, PGDATABASE: "nilo_test" }, created_at: new Date().toISOString() };
  const location = paths(root); await mkdir(location.leases, { recursive: true }); const path = join(location.leases, `${serviceId}.json`); await writeJsonAtomic(path, value);
  return { service_id: serviceId, kind: value.kind, work_item_id: id, network, host: value.host, port: value.port, expires_at: expiresAt,
    lease: `.Nilo/runtime/test-services/leases/${serviceId}.json`, lease_sha256: sha256(value) };
}

export async function loadPostgresLease(root, leaseId, { workItemId, claimId, owner } = {}) {
  const value = await readJson(join(paths(root).leases, `${leaseId}.json`)).catch(() => { throw new Error("TEST-SERVICE-LEASE-NOT-FOUND"); });
  if (value.kind !== "postgres" || (workItemId !== undefined && (value.work_item_id !== workItemId || value.claim_id !== claimId || value.owner !== owner))) throw new Error("TEST-SERVICE-LEASE-IDENTITY-MISMATCH");
  if (Date.parse(value.expires_at) <= Date.now()) throw new Error("TEST-SERVICE-LEASE-EXPIRED: destruye el servicio y crea un lease nuevo");
  return value;
}

export async function releasePostgres({ project = ".", leaseId, apply = false } = {}) {
  if (!apply) throw new Error("TEST-SERVICE-APPLY-REQUIRED"); const root = await resolveProject(project); const value = await loadPostgresLease(root, leaseId, {});
  await invoke("docker", ["rm", "-f", value.container], root); await invoke("docker", ["network", "rm", value.network], root);
  return { released: leaseId, network: value.network };
}
