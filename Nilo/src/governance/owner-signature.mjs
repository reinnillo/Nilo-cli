import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { loadOwnerProfile, ownerHome, setOwnerProfile } from "#governance/owner-profile";
import { verifyAuthorityGrant } from "#governance/approval-authority";
import { bindingMatches } from "#execution/candidate-binding";

/**
 * Firma del propietario: la única señal real de presencia humana que Nilo
 * puede pedir.
 *
 * Una clave del mismo usuario que el agente puede usar sin más no autentica a
 * nadie: el agente la usaría igual. Lo que separa al propietario del agente es
 * algo que sólo el humano conoce, así que la clave privada se guarda cifrada
 * (PKCS#8 con passphrase) fuera del proyecto, y la passphrase se pide por la
 * terminal, nunca por argumento, variable de entorno ni stdin redirigido. Un
 * agente sin terminal no puede firmar; el propietario, en la suya, sí.
 *
 * La clave pública vive en el perfil de usuario, nunca en el del proyecto: un
 * archivo del repositorio no puede decidir qué clave es la del propietario.
 */

export const OWNER_KEY_FILE = "owner-ed25519.pem";
export const GRANT_ISSUER = "nilo-owner-signature";
/** Limitación que una unit high/critical certificada sin aislamiento tiene que aceptar antes de cerrar. */
export const ISOLATION_LIMITATION_FINDING = "ISOLATION-UNVERIFIED";
const MINIMUM_PASSPHRASE = 12;

export function ownerKeyPath() {
  return join(ownerHome(), "keys", OWNER_KEY_FILE);
}

function revocationsPath() {
  return join(ownerHome(), "runtime", "revoked-grants.json");
}

/**
 * Lee la passphrase de la terminal sin eco. Sin terminal no hay passphrase: es
 * justo lo que impide que un agente la aporte redirigiendo stdin.
 */
export async function ttyPassphrase(prompt) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error("OWNER-PASSPHRASE-TTY-REQUIRED: la passphrase se pide por la terminal y no se acepta por argumento, "
      + "entorno ni stdin redirigido. Ejecuta el comando tú mismo en tu terminal (en Claude Code, con el prefijo !).");
  }
  const { createInterface } = await import("node:readline/promises");
  const readline = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  // Sin eco: sólo se escribe el prompt, nunca lo que se teclea.
  readline._writeToOutput = (text) => { if (text.includes(prompt)) process.stderr.write(prompt); };
  try { return await readline.question(prompt); }
  finally { readline.close(); process.stderr.write("\n"); }
}

/**
 * Genera el par ed25519 del propietario: la privada cifrada en `~/.nilo/keys/`
 * y la pública en su perfil de usuario. No rota una clave existente: borrarla
 * es una decisión que el propietario toma a mano.
 */
export async function initOwnerKey({ project = ".", apply = false, askPassphrase = ttyPassphrase } = {}) {
  const root = await resolveProject(project);
  const path = ownerKeyPath();
  if (await exists(path)) {
    throw new Error(`OWNER-KEY-EXISTS: ya hay una clave en ${path}. Para rotarla, bórrala tú y vuelve a ejecutar owner:key:init; `
      + "los grants firmados con la anterior dejan de valer.");
  }
  if (!apply) return { status: "preview", private_key: path, public_key: "perfil de usuario (signing_public_key)" };
  const passphrase = await askPassphrase("Passphrase nueva de la clave del propietario: ");
  if (typeof passphrase !== "string" || passphrase.length < MINIMUM_PASSPHRASE) {
    throw new Error(`OWNER-KEY-PASSPHRASE-WEAK: la passphrase necesita al menos ${MINIMUM_PASSPHRASE} caracteres`);
  }
  if (await askPassphrase("Repite la passphrase: ") !== passphrase) throw new Error("OWNER-KEY-PASSPHRASE-MISMATCH: las dos passphrases no coinciden");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase },
  });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, privateKey, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await setOwnerProfile({ project: root, scope: "user", field: "signing_public_key", value: JSON.stringify(publicKey), apply: true, internal: true });
  return { status: "created", private_key: path, encrypted: true, public_key_sha256: sha256(publicKey) };
}

/**
 * Firma un grant con la clave del propietario, pidiendo su passphrase. Una
 * clave sin cifrar no cuenta: con ella firmaría cualquiera que lea el disco.
 */
export async function signOwnerGrant({ project = ".", grant, askPassphrase = ttyPassphrase } = {}) {
  const path = ownerKeyPath();
  if (!(await exists(path))) {
    throw new Error(`OWNER-KEY-REQUIRED: no hay clave del propietario en ${path}. Créala una vez con \`nilo owner:key:init --apply\` `
      + "(pide la passphrase por terminal) y vuelve a firmar.");
  }
  const pem = await readFile(path, "utf8");
  if (!pem.includes("ENCRYPTED PRIVATE KEY")) {
    throw new Error("OWNER-KEY-UNENCRYPTED: la clave del propietario no está cifrada con passphrase; sin passphrase no hay presencia humana que firmar");
  }
  const authority = await ownerAuthority(project);
  if (!authority) throw new Error("OWNER-KEY-PUBLIC-MISSING: el perfil de usuario confirmado no tiene signing_public_key; vuelve a crear la clave");
  const passphrase = await askPassphrase("Passphrase de la clave del propietario: ");
  let privateKey;
  try { privateKey = createPrivateKey({ key: pem, format: "pem", passphrase }); }
  catch { throw new Error("OWNER-SIGN-PASSPHRASE-INVALID: la passphrase no abre la clave del propietario"); }
  const derived = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
  if (derived.trim() !== String(authority.publicKey).trim()) {
    throw new Error("OWNER-KEY-MISMATCH: la clave privada no corresponde a la signing_public_key del perfil de usuario");
  }
  return { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
}

/**
 * Autoridad con la que se verifican los grants del propietario: la clave
 * pública del perfil de **usuario** confirmado y su lista de revocados. Nunca
 * del perfil del proyecto, que el repositorio podría fijar.
 */
export async function ownerAuthority(project = ".") {
  const profile = await loadOwnerProfile(project).catch(() => null);
  const publicKey = profile?.effective.signing_public_key;
  if (!publicKey) return null;
  const revoked = (await exists(revocationsPath())) ? await readJson(revocationsPath()).catch(() => null) : null;
  return { publicKey, revokedIds: Array.isArray(revoked?.revoked) ? revoked.revoked.map((entry) => entry.grant_id) : [] };
}

export async function revokeOwnerGrant({ grantId, reason = null, apply = false } = {}) {
  if (typeof grantId !== "string" || !grantId.trim()) throw new Error("owner:revoke requiere --grant-id");
  const path = revocationsPath();
  const current = (await exists(path)) ? await readJson(path) : { schema_version: "1.0.0", revoked: [] };
  if (current.revoked.some((entry) => entry.grant_id === grantId)) return { status: "already-revoked", grant_id: grantId };
  if (!apply) return { status: "preview", grant_id: grantId };
  current.revoked.push({ grant_id: grantId.trim(), revoked_at: new Date().toISOString(), reason });
  await writeJsonAtomic(path, current);
  return { status: "revoked", grant_id: grantId.trim(), path };
}

export function grantsDirectory(root) {
  return join(root, ".Nilo", "runtime", "grants");
}

/**
 * El grant del propietario que hoy vale para esta unit y este actor: firmado
 * con la clave del perfil de usuario, vigente, no revocado y sobre el mismo
 * candidato. El más reciente primero; si ninguno vale, se dice por qué, para
 * que el siguiente paso sea volver a firmar y no adivinar.
 */
export async function currentOwnerGrant(project, workItemId, owner) {
  const root = await resolveProject(project);
  const authority = await ownerAuthority(root);
  const directory = grantsDirectory(root);
  if (!authority || !(await exists(directory))) return { envelope: undefined, authority: undefined, reason: authority ? "sin grants" : "sin clave del propietario" };
  const envelopes = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) {
    const envelope = await readJson(join(directory, name)).catch(() => null);
    if (envelope?.grant?.issuer === GRANT_ISSUER && envelope.grant.work_item_id === workItemId && (!owner || envelope.grant.owner === owner)) envelopes.push(envelope);
  }
  envelopes.sort((left, right) => Date.parse(right.grant.not_before) - Date.parse(left.grant.not_before));
  let reason = envelopes.length ? null : "sin grants para esta unit";
  for (const envelope of envelopes) {
    try { verifyAuthorityGrant(envelope, authority); } catch (error) { reason ??= error.message; continue; }
    if (!envelope.grant.candidate_binding || !bindingMatches(root, envelope.grant.candidate_binding)) { reason ??= "GRANT-CANDIDATE-MISMATCH"; continue; }
    return { envelope, authority, grant_id: envelope.grant.id, reason: null };
  }
  return { envelope: undefined, authority: undefined, reason };
}
