import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { safeSessionName, legacySessionName } from "#core/session-key";
import { exists } from "#core/paths";
import { t } from "#core/texts";
import { isLegacyRegistryName } from "#runtime/live-subagents";

/** Los nombres antiguos no son identidad; sólo se migran registros que incluyen el id original. */
export async function sessionRegistryMigration(root) {
  const directory = join(root, ".Nilo", "runtime", "context");
  if (!(await exists(directory))) return { targets: [], retirements: [], unverified: [] };
  const targets = [], retirements = [], unverified = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!isLegacyRegistryName(entry.name)) continue;
    const relative_path = `.Nilo/runtime/context/${entry.name}`;
    if (!entry.isFile()) { unverified.push(relative_path); continue; }
    const path = join(directory, entry.name);
    const content = await readFile(path);
    let record;
    try { record = JSON.parse(content.toString("utf8")); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      unverified.push(relative_path); continue;
    }
    const id = record?.session_id;
    const oldName = typeof id === "string" ? legacySessionName(id) : null;
    if (!oldName || /^\.+$/.test(oldName) || entry.name !== `agents-${oldName}.json` || !Array.isArray(record.agents)) {
      unverified.push(relative_path); continue;
    }
    const next = `agents-${safeSessionName(id)}.json`;
    const destination = join(directory, next);
    if (await exists(destination)) {
      const existing = await readFile(destination);
      if (!existing.equals(content)) throw new Error(t`SESSION-MIGRATION-CONFLICT: ${relative_path} y ${next} difieren`);
    }
    targets.push({ relative_path: `.Nilo/runtime/context/${next}`, content });
    retirements.push({ relative_path, path });
  }
  return { targets, retirements, unverified };
}
