import { sha256 } from "./json.mjs";
import { requireExecutionClaim } from "./claims.mjs";
import { requireActiveConnector } from "./connectors.mjs";
import { confinedPath } from "./paths.mjs";
import { verifyAuthorityGrant } from "./approval-authority.mjs";

export function operationScope(operation) {
  return { executable: operation.executable, executable_sha256: operation.executable_sha256,
    args: operation.args, cwd: operation.cwd, environment_sha256: operation.environment_sha256,
    network_policy: operation.network_policy, network_allowlist: operation.network_allowlist,
    execution_class: operation.execution_class, connector_id: operation.connector_id ?? null,
    operation_id: operation.operation_id ?? null, target: operation.target ?? null };
}

export async function authorizeOperation({ root, workItemId, claimId, owner, operation, runner, envelope, authority, candidate }) {
  const { claim } = await requireExecutionClaim(root, workItemId, { claimId, owner });
  await confinedPath(root, operation.cwd);
  const kind = operation.execution_class ?? "sensitive";
  if (!["local", "operational", "sensitive"].includes(kind)) throw new Error("EXECUTION-CLASS-INVALID");
  let connector = null;
  if (kind !== "local") {
    if (!operation.connector_id || !operation.operation_id || !operation.target) throw new Error("EXECUTION-CONNECTOR-TARGET-REQUIRED");
    connector = await requireActiveConnector(root, operation.connector_id, operation.operation_id);
    if (!connector.entry.descriptor.endpoints.includes(operation.target)) throw new Error("CONNECTOR-TARGET-MISMATCH");
    if (kind === "operational" && connector.operation.type !== "read") throw new Error("OPERATIONAL-READ-ONLY");
  }
  // Only a host-owned runner can make these claims trustworthy. The ordinary
  // in-process CLI explicitly does not provide an adversarial trust boundary.
  if (kind === "local" && runner?.enforces_network === true && runner?.isolates_credentials === true && runner?.confines_workspace === true && ["deny", "loopback"].includes(operation.network_policy) && !operation.environment_allowlist.length) {
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false };
  }
  const grant = verifyAuthorityGrant(envelope, authority);
  if (grant.project !== root || grant.work_item_id !== workItemId || grant.owner !== owner || grant.execution_class !== kind) throw new Error("GRANT-SCOPE-MISMATCH");
  if (!Array.isArray(grant.operation_hashes) || !grant.operation_hashes.includes(sha256(operationScope(operation)))) throw new Error("GRANT-OPERATION-MISMATCH");
  if (kind === "sensitive" && (grant.single_use !== true || grant.candidate_sha256 !== sha256(candidate) || runner?.external_authority !== true || typeof authority?.consumeGrant !== "function")) throw new Error("SENSITIVE-EXTERNAL-BROKER-REQUIRED");
  if (!runner?.enforces_network && !(kind === "local" && grant.allow_unisolated_local === true)) throw new Error("NETWORK-ISOLATION-REQUIRED");
  return { mode: kind === "local" ? "local-explicit-unisolated" : kind, grant_id: grant.id, connector: connector?.receipt ?? null,
    human_authenticated: false, authority: "host-supplied-key; same-user-key-is-not-human-authentication" };
}
