import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { readHistory } from "#work/history-store";
import { unitFile } from "#work/unit-ref";
import { withLock } from "#core/lock";
import { requireAuthorization } from "#work/human-gate";

const MAX_AUTHORIZATION_MS = 24 * 60 * 60 * 1000;

function strings(values, label) {
  if (!Array.isArray(values) || !values.length || values.some((value) => typeof value !== "string" || !value.trim())) {
    throw new Error(`${label} debe contener al menos un valor no vacio`);
  }
  return [...new Set(values.map((value) => value.trim()))].sort();
}

export async function createSecurityAuthorization({
  project = ".",
  id,
  authorizedBy,
  objective,
  environment,
  targets = [],
  rollback,
  expiresAt,
}) {
  assertString(authorizedBy, "authorized-by");
  assertString(objective, "objective", { min: 12 });
  assertString(environment, "environment", { min: 3 });
  assertString(rollback, "rollback", { min: 12 });
  assertString(expiresAt, "expires-at");
  const targetList = strings(targets, "targets");
  const expiry = Date.parse(expiresAt);
  const now = Date.now();
  if (!Number.isFinite(expiry) || expiry <= now) throw new Error("expires-at debe ser una fecha futura valida");
  if (expiry - now > MAX_AUTHORIZATION_MS) throw new Error("La autorizacion activa no puede exceder 24 horas");

  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const { item } = await getWorkItem(root, id);
  if (item.risk !== "l5" || item.security?.level !== "L5") throw new Error("La autorizacion activa requiere una unit L5");
  if (item.security.mode !== "active") throw new Error("La unit no declara pruebas activas");
  // Una prueba activa actúa sobre un entorno: la autoriza el propietario por
  // adelantado en el Human-Gate de la initiative (H5, 8.0.0), no en el momento.
  const humanGate = await requireAuthorization(root, id, { header: "Seguridad",
    question: `¿Autorizas que Nilo haga pruebas de ataque reales contra «${environment}» para comprobar la seguridad de este trabajo?` });
  return withLock(paths.locks, "control", async () => {
    const body = {
      schema_version: "1.2.0",
      work_item_id: id,
      authorized_by: authorizedBy,
      objective,
      environment,
      targets: targetList,
      rollback,
      safe_test: item.security.safe_test,
      scope: "active-security-test-only",
      grants_automatic_permission: false,
      human_gate: humanGate,
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(expiry).toISOString(),
    };
    const receipt = { body, body_sha256: sha256(body) };
    await mkdir(paths.securityAuthorizations, { recursive: true });
    const path = unitFile(paths.securityAuthorizations, id, `-${now}.json`);
    await writeJsonAtomic(path, receipt);
    return { path: safeRelativePath(path.slice(root.length + 1)), receipt };
  });
}

export async function verifySecurityAuthorization(project = ".", authorizationPath, { id } = {}) {
  const root = await resolveProject(project);
  const safe = safeRelativePath(authorizationPath, "security-authorization");
  const absolute = underRoot(root, safe);
  if (!(await exists(absolute))) return { ok: false, errors: [`autorizacion inexistente: ${safe}`], path: safe };
  const receipt = await readJson(absolute);
  const errors = [];
  if (receipt.body_sha256 !== sha256(receipt.body)) errors.push("body_sha256 no coincide");
  if (id && receipt.body.work_item_id !== id) errors.push("work_item_id no coincide");
  let item = null;
  try { item = (await getWorkItem(root, receipt.body.work_item_id)).item; }
  catch (error) { errors.push(error.message); }
  if (item) {
    if (item.risk !== "l5" || item.security?.mode !== "active") errors.push("la unit ya no es L5 activa");
    if (receipt.body.safe_test !== item.security?.safe_test) errors.push("safe_test no coincide con la unit");
  }
  if (Date.parse(receipt.body.expires_at) <= Date.now()) errors.push("autorizacion expirada");
  if (receipt.body.grants_automatic_permission !== false) errors.push("L5 no puede conceder permiso automatico");
  return { ok: errors.length === 0, errors, receipt, path: safe, sha256: sha256(await readFile(absolute)) };
}

export async function verifySecurityRetestPrerequisite(project = ".", id) {
  const root = await resolveProject(project);
  const history = await readHistory(root, id);
  if (!history) return { ok: false, errors: ["no existe historial de auditoria"] };
  const certified = [...(history.events ?? [])].reverse().find((event) => event.role === "auditor" && event.outcome === "PASS");
  return certified
    ? { ok: true, errors: [], auditor_event: certified }
    : { ok: false, errors: ["mitigacion sin certificacion PASS del auditor"] };
}
