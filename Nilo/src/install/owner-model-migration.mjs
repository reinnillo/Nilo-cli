import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson, sha256 } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { verifySignedEnvelope } from "#governance/approval-authority";
import { loadOwnerProfile, ownerHome } from "#governance/owner-profile";
import { LEGACY_WAIVER_ISSUER, WAIVER_ISSUER, waiversDirectory } from "#governance/quality-waiver";
import { EVIDENCE_ATTESTATION_ISSUER, LEGACY_ATTESTATION_ISSUER } from "#governance/evidence-attestation";
import { appendQuestions, humanGatePath, readHumanGate } from "#work/human-gate";

/**
 * Migración a 8.0.0 (M1): lo que un proyecto 7.x guarda del modelo de firmas y
 * esperas del propietario pasa al modelo nuevo, sin perder ninguna decisión.
 *
 * - El `human_gate` en texto de una unit abierta pasa a una pregunta
 *   `authorization` del Human-Gate de su initiative, con `needed_before: close`,
 *   que es donde 7.x la exigía. Si ya se decidió con `await:owner:resolve`, la
 *   pregunta llega respondida con ese texto.
 * - Un `awaiting_owner` abierto pasa a una pregunta `decision` Sí/No que retiene
 *   la unit hasta responderse, como la retenía la espera.
 * - Las `owner_decisions` que no respondían a un gate pasan a `decisions[]` de la
 *   unit, con `role: owner` y `migrated_from`.
 * - Las exenciones y atestaciones firmadas pasan a registros con
 *   `migrated_from: owner-signature` y quien las firmó, si la firma verifica con
 *   la clave del perfil y no está revocada. Si no, se archivan, igual que los
 *   grants: ya no autorizan nada.
 *
 * Todo es puro respecto al disco: devuelve contenido y retiradas para que
 * `upgrade` los escriba con su backup y su rollback. Es idempotente porque lo que
 * convierte deja de estar en su forma de 7.x.
 */

export const MIGRATED_FROM = "owner-signature";
const VIA = "upgrade-8.0.0";
const ARCHIVE = ".Nilo/archive/owner-signature";
const LEGACY_FIELDS = ["human_gate", "awaiting_owner", "owner_decisions"];

const keyFor = (kind, unitId) => `migrated:${kind}:${unitId.toLowerCase().replace(/[^a-z0-9:_.-]/g, "-")}`.slice(0, 80);

/** Una pregunta del gate termina en "?": el texto libre de 7.x se envuelve si no lo hace. */
function asQuestion(text, unitId) {
  const value = String(text).trim();
  if (value.endsWith("?") && value.length >= 8) return value;
  const bare = value.replace(/^[¿¡\s]+|[.!?\s]+$/g, "");
  return bare.length >= 6 ? `¿${bare}?` : `¿Autorizas lo que pide ${unitId}: ${bare}?`;
}

/** ¿Tiene la unit algo del modelo de 7.x? */
export function hasOwnerModelFields(item) {
  return LEGACY_FIELDS.some((field) => Object.hasOwn(item ?? {}, field));
}

/**
 * La unit sin los campos de 7.x, las preguntas que su initiative recibe y las
 * decisiones que la unit conserva. `ownerId` es quien decidía en 7.x.
 */
export function convertUnit(item, { ownerId = null } = {}) {
  if (!hasOwnerModelFields(item)) return { item, questions: [] };
  const questions = [];
  const decisions = [];
  const gate = typeof item.human_gate === "string" && item.human_gate.trim() ? item.human_gate.trim() : null;
  const ownerDecisions = Array.isArray(item.owner_decisions) ? item.owner_decisions : [];
  const gateDecision = gate ? ownerDecisions.find((entry) => entry?.human_gate === item.human_gate) : null;
  if (gate) {
    questions.push({ input: { kind: "authorization", header: "Autorizar", question: asQuestion(gate, item.id), affects: [item.id],
      needed_before: "close", key: keyFor("human-gate", item.id) },
    answer: gateDecision ? { choice: { other: String(gateDecision.decision) }, note: "decidido en 7.x con await:owner:resolve",
      answered_at: gateDecision.decided_at ?? null, via: VIA } : null });
  }
  const waiting = item.awaiting_owner && typeof item.awaiting_owner === "object" ? item.awaiting_owner : null;
  // Una espera que planteaba el gate ya está en su pregunta de autorización.
  if (waiting && !(gate && waiting.human_gate === item.human_gate)) {
    questions.push({ input: { kind: "decision", header: "Decidir", question: asQuestion(waiting.question, item.id),
      options: [{ label: "Sí", description: "La unit sigue como plantea la pregunta" },
        { label: "No", description: "La unit no sigue así: el planner la replantea con la respuesta" }],
      affects: [item.id], needed_before: "work", key: keyFor("awaiting-owner", item.id) }, answer: null });
  }
  for (const entry of ownerDecisions) {
    if (entry === gateDecision || !entry || typeof entry !== "object") continue;
    decisions.push({ role: "owner", agent_id: ownerId ?? "owner",
      decision: `${String(entry.question ?? "").trim()} → ${String(entry.decision ?? "").trim()}`,
      decided_at: entry.decided_at ?? item.updated_at, migrated_from: "owner_decisions" });
  }
  const next = Object.fromEntries(Object.entries(item).filter(([key]) => !LEGACY_FIELDS.includes(key)));
  if (decisions.length) next.decisions = [...(Array.isArray(item.decisions) ? item.decisions : []), ...decisions];
  return { item: next, questions };
}

/**
 * El Human-Gate de cada initiative con las preguntas que recibe. Una pregunta ya
 * migrada (por su `key`) no se vuelve a añadir.
 */
export async function gateTargets(root, pendingByInitiative, unitsByInitiative) {
  const targets = [];
  const now = new Date().toISOString();
  const same = (left, right) => left.kind === right.kind && left.question === right.question;
  for (const [initiativeId, entries] of [...pendingByInitiative.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const gate = await readHumanGate(root, initiativeId);
    const known = new Set(gate.questions.map((question) => question.key).filter(Boolean));
    // El gate no admite dos pendientes con el mismo texto: las units que
    // plantean la misma pregunta comparten una, y una pendiente que ya existía
    // con ese texto suma sus units.
    let questions = gate.questions;
    const fresh = [];
    for (const entry of entries.filter((value) => !known.has(value.input.key))) {
      if (!entry.answer) {
        const twin = fresh.find((other) => !other.answer && same(other.input, entry.input));
        if (twin) { twin.input = { ...twin.input, affects: [...twin.input.affects, ...entry.input.affects] }; continue; }
        const existing = questions.find((question) => !question.answer && same(question, entry.input));
        if (existing) {
          if (existing.affects.length) {
            questions = questions.map((question) => (question === existing
              ? { ...question, affects: [...new Set([...question.affects, ...entry.input.affects])].sort() } : question));
          }
          continue;
        }
        fresh.push({ ...entry, input: { ...entry.input } });
        continue;
      }
      // Una respondida no choca con una pendiente del mismo texto si dice que es la decisión de 7.x.
      const clash = [...questions, ...fresh.map((value) => value.input)].some((question) => !question.answer && same(question, entry.input));
      fresh.push({ ...entry, input: clash ? { ...entry.input, question: entry.input.question.replace(/\?$/, " (decidida en 7.x)?") } : entry.input });
    }
    if (!fresh.length && questions === gate.questions) continue;
    const { gate: next, added } = appendQuestions({ ...gate, questions }, fresh.map((entry) => entry.input),
      { units: unitsByInitiative.get(initiativeId) ?? new Set(), source: "nilo", openedBy: VIA, now });
    const answers = new Map(fresh.map((entry, index) => [added[index].id, entry.answer]));
    const written = next.questions.map((question) => (answers.get(question.id) ? { ...question, answer: answers.get(question.id) } : question));
    targets.push({ relative_path: relative(root, humanGatePath(root, initiativeId)).replaceAll("\\", "/"),
      content: `${JSON.stringify({ ...next, questions: written }, null, 2)}\n` });
  }
  return targets;
}

/** La clave pública del perfil de usuario y los revocados: con ellos firmaba el propietario en 7.x. */
async function legacyAuthority(root) {
  const profile = await loadOwnerProfile(root).catch(() => null);
  const publicKey = profile?.user?.state === "confirmed" ? profile.user.frontmatter?.signing_public_key ?? null : null;
  const revocations = join(ownerHome(), "runtime", "revoked-grants.json");
  const revoked = (await exists(revocations)) ? await readJson(revocations).catch(() => null) : null;
  return { publicKey, revokedIds: Array.isArray(revoked?.revoked) ? revoked.revoked.map((entry) => entry.grant_id) : [] };
}

async function jsonFiles(directory) {
  if (!(await exists(directory))) return [];
  return (await readdir(directory)).filter((name) => name.endsWith(".json")).sort().map((name) => join(directory, name));
}

/** Por qué un sobre de 7.x no se convierte, o `null` si verifica. */
function verification(envelope, authority) {
  if (!authority.publicKey) return "el perfil de usuario no tiene la clave con la que se firmó";
  try { verifySignedEnvelope(envelope, authority); return null; } catch (error) { return error.message; }
}

/**
 * Las exenciones, atestaciones y grants firmados de 7.x: los registros que se
 * convierten, los que se archivan y por qué.
 */
export async function signedRecordTargets(root) {
  const authority = await legacyAuthority(root);
  const targets = [];
  const retirements = [];
  const report = { converted: [], archived: [] };
  const rel = (path) => relative(root, path).replaceAll("\\", "/");
  const archive = async (path, reason) => {
    const original = rel(path);
    // Se copian sus bytes tal cual: archivar no es reescribir.
    targets.push({ relative_path: `${ARCHIVE}/${original.replace(/^\.Nilo\/runtime\//, "")}`, content: await readFile(path) });
    retirements.push({ relative_path: original, path });
    report.archived.push({ path: original, reason });
  };
  const convert = (path, key, record) => {
    targets.push({ relative_path: rel(path), content: `${JSON.stringify({ [key]: record, [`${key}_sha256`]: sha256(record) }, null, 2)}\n` });
    report.converted.push({ path: rel(path), id: record.id });
  };
  for (const path of await jsonFiles(waiversDirectory(root))) {
    const envelope = await readJson(path).catch(() => null);
    if (envelope?.grant?.issuer !== LEGACY_WAIVER_ISSUER) continue;
    const refused = verification(envelope, authority);
    if (refused) { await archive(path, refused); continue; }
    const { authentication, signed_by: signedBy, issuer, ...waiver } = envelope.grant;
    convert(path, "waiver", { ...waiver, issuer: WAIVER_ISSUER, decided_by: { role: "owner", agent_id: signedBy ?? "owner" }, migrated_from: MIGRATED_FROM });
  }
  const findings = harnessPaths(root).findings;
  for (const unit of (await exists(findings)) ? (await readdir(findings, { withFileTypes: true })).filter((entry) => entry.isDirectory()) : []) {
    for (const path of await jsonFiles(join(findings, unit.name, "attestations"))) {
      const envelope = await readJson(path).catch(() => null);
      if (envelope?.grant?.issuer !== LEGACY_ATTESTATION_ISSUER) continue;
      const refused = verification(envelope, authority);
      if (refused) { await archive(path, refused); continue; }
      const { authentication, signed_by: signedBy, issuer, ...attestation } = envelope.grant;
      convert(path, "attestation", { ...attestation, issuer: EVIDENCE_ATTESTATION_ISSUER,
        decided_by: { role: "owner", agent_id: signedBy ?? "owner" }, migrated_from: MIGRATED_FROM });
    }
  }
  for (const path of await jsonFiles(join(harnessPaths(root).runtime, "grants"))) await archive(path, "los grants del propietario no autorizan nada desde 8.0.0");
  return { targets, retirements, report };
}
