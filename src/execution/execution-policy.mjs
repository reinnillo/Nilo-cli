import { either, p, t } from "#core/texts";
import { requireExecutionClaim } from "#work/claims";
import { confinedPath } from "#core/paths";

export function operationScope(operation) {
  return { requested_executable: operation.requested_executable ?? null,
    executable: operation.executable, executable_sha256: operation.executable_sha256,
    npm_cli: operation.npm_cli ? { path: operation.npm_cli.path, sha256: operation.npm_cli.sha256,
      shim: operation.npm_cli.shim } : null,
    nilo_cli: operation.nilo_cli ? { path: operation.nilo_cli.path, sha256: operation.nilo_cli.sha256 } : null,
    args: operation.args, cwd: operation.cwd, environment_sha256: operation.environment_sha256,
    network_policy: operation.network_policy, network_allowlist: operation.network_allowlist };
}

const CONTAINED_NETWORK = new Set(["deny", "loopback"]);

/** La operación pide más de lo que el carril local da: red abierta o entorno heredado. */
function notContained(operation) {
  return new Error(t(p`LOCAL-OPERATION-NOT-CONTAINED: la operación pide red ${operation.network_policy}`,
    p`${either(operation.environment_allowlist?.length, " y entorno heredado", "")}; el carril local sólo admite red deny o loopback sin entorno heredado`));
}

/**
 * El carril de una operación de la unit (9.0.0): se ejecuta sin propuesta ni
 * aprobación. Lo que decide si corre es el claim de la unit, y dónde, el host:
 * desde 13.0.0 no hay otro carril. Corre contenida en red y entorno, pero nada lo
 * verifica, y el registro lo dice.
 */
export async function authorizeOperation({ root, governanceRoot = root, executionRoot = root, workItemId, claimId, owner, operation }) {
  const { claim } = await requireExecutionClaim(governanceRoot, workItemId, { claimId, owner });
  await confinedPath(executionRoot, operation.cwd);
  if (!CONTAINED_NETWORK.has(operation.network_policy) || operation.environment_allowlist?.length) throw notContained(operation);
  return { mode: "unit-local-host", claim_id: claim.claim_id, human_authenticated: false,
    network_enforced: false, enforcement_verified: false };
}
