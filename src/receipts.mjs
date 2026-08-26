import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256 } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";

const CLOSE_NAME = /^close-[a-z0-9]+-[A-Z0-9][A-Z0-9._-]{2,79}-\d+\.json$/;

export function validateCloseReceipt(receipt, name = "receipt") {
  const errors = [];
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return [`${name}: debe ser objeto JSON`];
  if (!receipt.body || typeof receipt.body !== "object" || Array.isArray(receipt.body)) errors.push(`${name}: falta body objeto`);
  if (typeof receipt.body_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.body_sha256)) errors.push(`${name}: body_sha256 invalido`);
  if (receipt.body && receipt.body_sha256 !== sha256(receipt.body)) errors.push(`${name}: body_sha256 no coincide`);
  if (receipt.body?.result !== "DONE") errors.push(`${name}: body.result debe ser DONE`);
  if (typeof receipt.body?.session_id !== "string" || !receipt.body.session_id.startsWith("close-")) errors.push(`${name}: session_id invalido`);
  if (typeof receipt.body?.work_item_id !== "string") errors.push(`${name}: work_item_id ausente`);
  return errors;
}

export async function verifySessionReceipts(project = ".") {
  const root = await resolveProject(project);
  const directory = harnessPaths(root).sessions;
  if (!(await exists(directory))) return { ok: true, errors: [], receipts: [] };
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const errors = [];
  const receipts = [];
  for (const name of names) {
    if (!CLOSE_NAME.test(name)) errors.push(`sessions/${name}: nombre no corresponde a un close receipt; mueve artefactos auxiliares a .harness/runtime/evidence/`);
    try {
      const receipt = await readJson(join(directory, name));
      errors.push(...validateCloseReceipt(receipt, `sessions/${name}`));
      receipts.push({ name, receipt, sha256: sha256(await readFile(join(directory, name))) });
    } catch (error) {
      errors.push(`sessions/${name}: JSON/SCHEMA_INVALID: ${error.message}`);
    }
  }
  return { ok: errors.length === 0, errors, receipts };
}
