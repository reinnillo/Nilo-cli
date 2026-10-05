import { requireExecutionClaim } from "#work/claims";
import { confinedPath } from "#core/paths";
import { declaredHostLane } from "#execution/code-unit";
import { getWorkItem } from "#work/work-items";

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

/**
 * Por qué una operación local no tiene carril y cuál es su salida (S1, 8.0.0).
 *
 * El carril local sólo lo dan el runner aislado o el carril de host que el
 * planner declaró en el contrato de la unit. El rechazo nombra la capacidad
 * exacta que le falta al runner y las dos salidas, ninguna de las cuales
 * depende del propietario.
 */
function localRefusal(runner, operation, workItemId) {
  const missing = ["enforces_network", "isolates_credentials", "confines_workspace"].filter((name) => runner?.[name] !== true);
  if (runner && !missing.length) {
    // El runner aísla; lo que no encaja es la operación.
    return new Error(`LOCAL-OPERATION-NOT-CONTAINED: la operación pide red ${operation.network_policy}`
      + `${operation.environment_allowlist?.length ? " y entorno heredado" : ""}; el carril local sólo admite red deny o loopback sin entorno heredado`);
  }
  const cause = runner ? `el runner ${runner.name ?? "configurado"} no acredita: ${missing.join(", ")}` : "no hay runner de aislamiento configurado en este proyecto";
  return new Error(`RUNNER-PROVISION-REQUIRED: ${cause}. Una ejecución local se certifica en el runner aislado: `
    + "`nilo tools:ensure runner --apply` instala Docker si falta y construye y registra la imagen desde la toolchain del proyecto. "
    + `Si la prueba necesita el host (p. ej. Docker real), el planner lo declara en el contrato de ${workItemId}: `
    + "code_unit.acceptance.runner: host con host_reason, y su recibo queda no aislado.");
}

/**
 * El carril de una operación de la unit (9.0.0): se ejecuta sin propuesta ni
 * aprobación. Lo que decide si corre es el claim de la unit y dónde: el runner
 * aislado si contiene la operación, o el carril de host que declara su contrato.
 */
export async function authorizeOperation({ root, governanceRoot = root, executionRoot = root, workItemId, claimId, owner, operation, runner }) {
  const { claim } = await requireExecutionClaim(governanceRoot, workItemId, { claimId, owner });
  if (!(operation.external_mounts?.length)) await confinedPath(executionRoot, operation.cwd);
  // Sólo un runner del host puede montar fuera del proyecto.
  if (operation.external_mounts?.length && runner?.name !== "docker") throw new Error("DOCKER-EXTRA-MOUNT-RUNNER-REQUIRED");
  const contained = CONTAINED_NETWORK.has(operation.network_policy) && !operation.environment_allowlist?.length;
  if (contained && runner?.enforces_network === true && runner?.isolates_credentials === true && runner?.confines_workspace === true) {
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: true, enforcement_verified: true };
  }
  // Fuera del runner, sólo el carril de host que el planner declaró: corre
  // contenido en red y entorno, pero nada lo verifica, y el recibo lo dice.
  const lane = declaredHostLane((await getWorkItem(governanceRoot, workItemId)).item);
  if (lane && contained) {
    return { mode: "unit-local-host", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: false, enforcement_verified: false, host_reason: lane.reason };
  }
  throw localRefusal(runner, operation, workItemId);
}
