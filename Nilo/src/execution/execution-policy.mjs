import { requireExecutionClaim } from "#work/claims";
import { confinedPath } from "#core/paths";
import { executionLane } from "#execution/isolation";
import { getWorkItem } from "#work/work-items";
import { readHarnessConfig } from "#install/install";

export function operationScope(operation) {
  return { requested_executable: operation.requested_executable ?? null,
    executable: operation.executable, executable_sha256: operation.executable_sha256,
    npm_cli: operation.npm_cli ? { path: operation.npm_cli.path, sha256: operation.npm_cli.sha256,
      shim: operation.npm_cli.shim } : null,
    nilo_cli: operation.nilo_cli ? { path: operation.nilo_cli.path, sha256: operation.nilo_cli.sha256 } : null,
    args: operation.args, cwd: operation.cwd, environment_sha256: operation.environment_sha256,
    network_policy: operation.network_policy, network_allowlist: operation.network_allowlist,
    external_mounts: operation.external_mounts ?? [] };
}

const CONTAINED_NETWORK = new Set(["deny", "loopback"]);

const RUNNER_CAPABILITIES = ["enforces_network", "isolates_credentials", "confines_workspace"];

/** La operación pide más de lo que un carril local da: red abierta o entorno heredado. */
function notContained(operation) {
  return new Error(`LOCAL-OPERATION-NOT-CONTAINED: la operación pide red ${operation.network_policy}`
    + `${operation.environment_allowlist?.length ? " y entorno heredado" : ""}; el carril local sólo admite red deny o loopback sin entorno heredado`);
}

/**
 * Un runner que no acredita aislamiento, o ninguno con `isolation: docker` (H1,
 * 9.0.0). Nombra lo que le falta y las dos salidas: reconstruirlo o volver al host.
 */
function runnerUnavailable(runner) {
  const missing = RUNNER_CAPABILITIES.filter((name) => runner?.[name] !== true);
  const cause = runner ? `el runner ${runner.name ?? "configurado"} no acredita: ${missing.join(", ")}`
    : "el proyecto aísla las pruebas con Docker y no hay runner Docker que ejecute";
  return new Error(`ISOLATION-RUNNER-UNAVAILABLE: ${cause}. `
    + "`nilo tools:ensure runner --apply` instala Docker si falta y reconstruye la imagen; si el proyecto no necesita aislamiento, "
    + "el propietario vuelve al host con `nilo isolation host --apply`.");
}

/**
 * El carril de una operación de la unit (9.0.0): se ejecuta sin propuesta ni
 * aprobación. Lo que decide si corre es el claim de la unit y dónde, el modo del
 * proyecto: el host por defecto, o el runner Docker con `isolation: docker`.
 */
export async function authorizeOperation({ root, governanceRoot = root, executionRoot = root, workItemId, claimId, owner, operation, runner }) {
  const { claim } = await requireExecutionClaim(governanceRoot, workItemId, { claimId, owner });
  if (!(operation.external_mounts?.length)) await confinedPath(executionRoot, operation.cwd);
  // Sólo un runner del host puede montar fuera del proyecto.
  if (operation.external_mounts?.length && runner?.name !== "docker") throw new Error("DOCKER-EXTRA-MOUNT-RUNNER-REQUIRED");
  const contained = CONTAINED_NETWORK.has(operation.network_policy) && !operation.environment_allowlist?.length;
  // Un runner presente ejecuta la operación: si no aísla, no hay carril, tampoco el del host.
  if (runner) {
    if (!RUNNER_CAPABILITIES.every((name) => runner[name] === true)) throw runnerUnavailable(runner);
    if (!contained) throw notContained(operation);
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: true, enforcement_verified: true };
  }
  const lane = executionLane(await readHarnessConfig(governanceRoot), (await getWorkItem(governanceRoot, workItemId)).item);
  if (lane.lane === "docker") throw runnerUnavailable(null);
  // En el host corre contenida en red y entorno, pero nada lo verifica, y el registro lo dice.
  if (!contained) throw notContained(operation);
  return { mode: "unit-local-host", claim_id: claim.claim_id, human_authenticated: false,
    network_enforced: false, enforcement_verified: false, host_reason: lane.reason };
}
