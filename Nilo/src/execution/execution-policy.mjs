import { sha256 } from "#core/json";
import { requireExecutionClaim } from "#work/claims";
import { requireActiveConnector } from "#agents/connectors";
import { confinedPath } from "#core/paths";
import { verifyAuthorityGrant } from "#governance/approval-authority";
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

export async function authorizeOperation({ root, workItemId, claimId, owner, operation, runner, envelope, authority, candidate, ownerPolicy = null }) {
  const { claim } = await requireExecutionClaim(root, workItemId, { claimId, owner });
  await confinedPath(root, operation.cwd);
  const kind = operation.execution_class ?? "sensitive";
  if (!["local", "operational", "sensitive", "release"].includes(kind)) throw new Error("EXECUTION-CLASS-INVALID");
  if (kind === "release") {
    const release = validateReleaseOperation(root, operation, candidate);
    return { mode: "release-owner-approval-required", claim_id: claim.claim_id, human_authenticated: false, release };
  }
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
    return { mode: "unit-local-isolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: true, enforcement_verified: true };
  }
  // Carril `record-only`: proceso local aprobado, con el aislamiento registrado
  // como NO verificado.
  //
  // El config que instala el arnés ya declara `execution.network.unenforced:
  // "record-only"`, y `spawnCaptured` ya sabe emitir ese recibo. Lo que faltaba
  // era la puerta: sin runner docker y sin grant firmado —y la CLI no expone
  // ninguna forma de aportar uno— toda ejecución moría en
  // `EXTERNAL-AUTHORITY-REQUIRED`. Medido en produccion: `quality:run` fallaba
  // para cualquier validacion, en cualquier unit, sin importar el riesgo, y con
  // el se caian `audit:create` y `close` del proyecto entero.
  //
  // No se lee de la configuracion del proyecto, que es escribible: lo concede el
  // propietario en la aprobacion de *esta* ejecucion, igual que
  // `--allow-unrestricted-network`. Y sigue acotado a lo que no puede sustituir
  // al aislamiento: solo clase `local`, red restringida y sin heredar entorno.
  if (kind === "local" && ownerPolicy?.unisolated_local === true
    && ["deny", "loopback"].includes(operation.network_policy) && !operation.environment_allowlist.length) {
    return { mode: "local-owner-approved-unisolated", claim_id: claim.claim_id, human_authenticated: false,
      network_enforced: false, enforcement_verified: false,
      warning: "network enforcement was not verified; local process was allowed by explicit owner approval" };
  }
  const grant = verifyAuthorityGrant(envelope, authority);
  if (grant.project !== root || grant.work_item_id !== workItemId || grant.owner !== owner || grant.execution_class !== kind) throw new Error("GRANT-SCOPE-MISMATCH");
  if (!Array.isArray(grant.operation_hashes) || !grant.operation_hashes.includes(sha256(operationScope(operation)))) throw new Error("GRANT-OPERATION-MISMATCH");
  if (kind === "sensitive" && (grant.single_use !== true || grant.candidate_sha256 !== sha256(candidate) || runner?.external_authority !== true || typeof authority?.consumeGrant !== "function")) throw new Error("SENSITIVE-EXTERNAL-BROKER-REQUIRED");
  if (!runner?.enforces_network && !(kind === "local" && grant.allow_unisolated_local === true)) throw new Error("NETWORK-ISOLATION-REQUIRED");
  return { mode: kind === "local" ? "local-explicit-unisolated" : kind, grant_id: grant.id, connector: connector?.receipt ?? null,
    human_authenticated: false, authority: "host-supplied-key; same-user-key-is-not-human-authentication" };
}
