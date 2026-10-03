import { sha256 } from "#core/json";
import { requireExecutionClaim } from "#work/claims";
import { requireActiveConnector } from "#agents/connectors";
import { confinedPath } from "#core/paths";
import { verifyAuthorityGrant } from "#governance/approval-authority";
import { declaredHostLane } from "#execution/code-unit";
import { getWorkItem } from "#work/work-items";
import { basename } from "node:path";
import { git } from "#core/git";

export function operationScope(operation) {
  return { requested_executable: operation.requested_executable ?? null,
    executable: operation.executable, executable_sha256: operation.executable_sha256,
    npm_cli: operation.npm_cli ? { path: operation.npm_cli.path, sha256: operation.npm_cli.sha256,
      shim: operation.npm_cli.shim } : null,
    nilo_cli: operation.nilo_cli ? { path: operation.nilo_cli.path, sha256: operation.nilo_cli.sha256 } : null,
    args: operation.args, cwd: operation.cwd, environment_sha256: operation.environment_sha256,
    network_policy: operation.network_policy, network_allowlist: operation.network_allowlist,
    execution_class: operation.execution_class, connector_id: operation.connector_id ?? null,
    operation_id: operation.operation_id ?? null, target: operation.target ?? null,
    external_mounts: operation.external_mounts ?? [],
    release_binding: operation.release_binding ?? null };
}

const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_EXECUTABLES = new Set(["git", "gh"]);

function executableName(operation) {
  return basename(operation.requested_executable ?? operation.executable)
    .replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

/** A release can publish only the exact immutable artifact approved by its owner. */
export function validateReleaseOperation(root, operation, candidate) {
  if (operation.network_policy !== "unrestricted") throw new Error("RELEASE-REQUIRES-EXPLICIT-NETWORK-OVERRIDE");
  if (operation.connector_id || operation.operation_id || operation.target) throw new Error("RELEASE-CONNECTORS-FORBIDDEN");
  if (operation.environment_allowlist?.length) throw new Error("RELEASE-INHERITED-SECRETS-FORBIDDEN");
  const executable = executableName(operation);
  if (!RELEASE_EXECUTABLES.has(executable)) throw new Error("RELEASE-EXECUTABLE-NOT-ALLOWED");
  const binding = operation.release_binding;
  if (!binding || binding.commit_sha !== candidate.commit_sha || !RELEASE_TAG.test(binding.tag ?? "")) throw new Error("RELEASE-BINDING-INVALID");
  if (executable === "git") {
    if (binding.kind === "git-tag") {
      const [subcommand, annotation, tag, commit, messageFlag, message] = operation.args;
      if (subcommand !== "tag" || annotation !== "-a" || tag !== binding.tag || commit !== binding.commit_sha || messageFlag !== "-m" || !message || operation.args.length !== 6) throw new Error("RELEASE-GIT-TAG-ARGS-INVALID");
    } else if (binding.kind === "git-push-tag") {
      const [subcommand, remote, refspec] = operation.args;
      if (subcommand !== "push" || remote !== binding.remote || refspec !== `refs/tags/${binding.tag}:refs/tags/${binding.tag}` || operation.args.length !== 3) throw new Error("RELEASE-GIT-PUSH-ARGS-INVALID");
      if (git(root, ["remote", "get-url", binding.remote]) !== binding.remote_url) throw new Error("RELEASE-REMOTE-DRIFT");
    } else throw new Error("RELEASE-GIT-KIND-INVALID");
  } else {
    const [release, create, tag] = operation.args;
    if (binding.kind !== "github-release" || release !== "release" || create !== "create" || tag !== binding.tag || optionValue(operation.args, "--target") !== binding.commit_sha) throw new Error("RELEASE-GH-ARGS-INVALID");
    if (optionValue(operation.args, "--repo") !== binding.repository || git(root, ["remote", "get-url", binding.remote]) !== binding.remote_url) throw new Error("RELEASE-GH-REMOTE-DRIFT");
    if (operation.args.includes("--generate-notes") || operation.args.includes("--draft") || operation.args.includes("--prerelease")) throw new Error("RELEASE-GH-UNBOUND-MODE-FORBIDDEN");
    if (operation.args.includes("--notes-file")) throw new Error("RELEASE-GH-NOTES-FILE-FORBIDDEN");
  }
  return { tag: binding.tag, commit_sha: binding.commit_sha, kind: binding.kind, remote: binding.remote ?? null };
}

const CONTAINED_NETWORK = new Set(["deny", "loopback"]);

/**
 * Por qué una operación local no tiene carril y cuál es su salida (S1, 8.0.0).
 *
 * El carril local sólo lo dan el runner aislado o el carril de host que el
 * planner declaró en el contrato de la unit. Hasta 7.1.2 había una tercera vía,
 * la firma del propietario (`owner:sign`), que obligaba a alguien a estar
 * delante de la terminal. El rechazo nombra la capacidad exacta que le falta al
 * runner y las dos salidas, ninguna de las cuales depende del propietario.
 */
function localRefusal(runner, operation, workItemId) {
  const missing = ["enforces_network", "isolates_credentials", "confines_workspace"].filter((name) => runner?.[name] !== true);
  if (runner && !missing.length) {
    // El runner aísla; lo que no encaja es la operación. La red de un servicio
    // de prueba existe, pero sólo con la aprobación de esa operación.
    return new Error(`LOCAL-OPERATION-NOT-CONTAINED: la operación pide red ${operation.network_policy}`
      + `${operation.environment_allowlist?.length ? " y entorno heredado" : ""}; el carril local sólo admite red deny o loopback sin entorno heredado`
      + (operation.test_service ? ". La red del servicio de prueba se concede al aprobar la operación (nilo execution:approve o una aprobación permanente que encaje)" : ""));
  }
  const cause = runner ? `el runner ${runner.name ?? "configurado"} no acredita: ${missing.join(", ")}` : "no hay runner de aislamiento configurado en este proyecto";
  return new Error(`RUNNER-PROVISION-REQUIRED: ${cause}. Una ejecución local se certifica en el runner aislado: `
    + "`nilo tools:ensure runner --apply` instala Docker si falta y construye y registra la imagen desde la toolchain del proyecto. "
    + `Si la prueba necesita el host (p. ej. Docker real), el planner lo declara en el contrato de ${workItemId}: `
    + "code_unit.acceptance.runner: host con host_reason, y su recibo queda no aislado.");
}

/**
 * Un servicio de prueba con lease sólo es alcanzable por la red interna que el
 * runner monta para él, y sus credenciales vienen del lease: el aislamiento lo
 * sigue imponiendo el runner. Lo que no hace es concederse solo: la red
 * allowlist exige que alguien la haya aprobado (una persona o una regla
 * permanente del propietario), y el carril efímero sin aprobación nunca entra.
 */
function isolatedTestService(operation, runner, approved) {
  return approved === true && runner?.name === "docker" && runner?.enforces_network === true && runner?.isolates_credentials === true
    && runner?.confines_workspace === true && operation.network_policy === "allowlist" && Boolean(operation.test_service)
    && JSON.stringify(operation.network_allowlist ?? []) === JSON.stringify(["postgres:5432"])
    && !(operation.environment_allowlist ?? []).length;
}

export async function authorizeOperation({ root, governanceRoot = root, executionRoot = root, workItemId, claimId, owner, operation, runner, envelope, authority, candidate, approved = false }) {
  const { claim } = await requireExecutionClaim(governanceRoot, workItemId, { claimId, owner });
  if (!(operation.external_mounts?.length)) await confinedPath(executionRoot, operation.cwd);
  const kind = operation.execution_class ?? "sensitive";
  if (!["local", "operational", "sensitive", "release"].includes(kind)) throw new Error("EXECUTION-CLASS-INVALID");
  if (kind === "release") {
    const release = validateReleaseOperation(governanceRoot, operation, candidate);
    return { mode: "release-owner-approval-required", claim_id: claim.claim_id, human_authenticated: false, release };
  }
  let connector = null;
  if (kind !== "local") {
    // Quien llega aquí con un comando local que necesita salir del runner (#50)
    // tiene que saber que esta clase no es su vía y cuál sí lo es.
    if (!operation.connector_id || !operation.operation_id || !operation.target) {
      throw new Error(`EXECUTION-CONNECTOR-TARGET-REQUIRED: la clase ${kind} autoriza una operación sobre un conector declarado `
        + "(connector_id, operation_id y target). Un comando local que necesita salir del runner aislado (p. ej. un e2e con "
        + "Docker real) no es un conector: el planner declara en el contrato de la unit el carril de host "
        + `(code_unit.acceptance.runner: host con host_reason) y ${workItemId} se certifica en el host, no aislado.`);
    }
    connector = await requireActiveConnector(governanceRoot, operation.connector_id, operation.operation_id);
    if (!connector.entry.descriptor.endpoints.includes(operation.target)) throw new Error("CONNECTOR-TARGET-MISMATCH");
    if (kind === "operational" && connector.operation.type !== "read") throw new Error("OPERATIONAL-READ-ONLY");
  }
  // Only a host-owned runner can make these claims trustworthy. The ordinary
  // in-process CLI explicitly does not provide an adversarial trust boundary.
  if (operation.external_mounts?.length && runner?.name !== "docker") throw new Error("DOCKER-EXTRA-MOUNT-RUNNER-REQUIRED");
  if (kind === "local" && runner?.enforces_network === true && runner?.isolates_credentials === true && runner?.confines_workspace === true && ["deny", "loopback"].includes(operation.network_policy) && !operation.environment_allowlist.length) {
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: true, enforcement_verified: true };
  }
  if (kind === "local" && isolatedTestService(operation, runner, approved)) {
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: true, enforcement_verified: true, network: "test-service" };
  }
  if (kind === "local") {
    // Fuera del runner, sólo el carril de host que el planner declaró: corre
    // contenido en red y entorno, pero nada lo verifica, y el recibo lo dice.
    const lane = declaredHostLane((await getWorkItem(governanceRoot, workItemId)).item);
    if (lane && CONTAINED_NETWORK.has(operation.network_policy) && !operation.environment_allowlist?.length) {
      return { mode: "unit-local-host", claim_id: claim.claim_id, human_authenticated: false,
        network_enforced: false, enforcement_verified: false, host_reason: lane.reason };
    }
    throw localRefusal(runner, operation, workItemId);
  }
  // Las clases con conector sólo las autoriza el broker externo del host: su
  // clave y su revocación las da el host, nunca el proyecto.
  const grant = verifyAuthorityGrant(envelope, authority);
  if (grant.project !== governanceRoot || grant.work_item_id !== workItemId || grant.owner !== owner || grant.execution_class !== kind) throw new Error("GRANT-SCOPE-MISMATCH");
  if (!Array.isArray(grant.operation_hashes) || !grant.operation_hashes.includes(sha256(operationScope(operation)))) throw new Error("GRANT-OPERATION-MISMATCH");
  if (kind === "sensitive" && (grant.single_use !== true || grant.candidate_sha256 !== sha256(candidate) || runner?.external_authority !== true || typeof authority?.consumeGrant !== "function")) throw new Error("SENSITIVE-EXTERNAL-BROKER-REQUIRED");
  if (!runner?.enforces_network) throw new Error("NETWORK-ISOLATION-REQUIRED");
  return { mode: kind, grant_id: grant.id, connector: connector?.receipt ?? null, human_authenticated: false,
    authority: "host-supplied-key; same-user-key-is-not-human-authentication" };
}
