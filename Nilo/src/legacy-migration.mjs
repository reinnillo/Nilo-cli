import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { exists, resolveProject, safeRelativePath, underRoot } from "./paths.mjs";
import { sha256, writeJsonAtomic, readJson } from "./json.mjs";

const EXCLUDED = /(^|\/)(runtime|sessions|cache|tmp|logs?|secrets?|\.env)(\/|$)|(?:token|credential|private[_-]?key)/i;

async function files(root, base = root) {
  const { readdir } = await import("node:fs/promises"); const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await files(path, base));
    else if (entry.isFile()) out.push(relative(base, path).replaceAll("\\", "/"));
  }
  return out.sort();
}

export async function migrateLegacyHarness({ project = ".", apply = false } = {}) {
  const root = await resolveProject(project); const legacy = join(root, ".harness");
  if (!(await exists(legacy))) return { applied: false, idempotent: true, actions: [], reason: "legacy-absent" };
  const candidates = await files(legacy);
  const included = candidates.filter((path) => !EXCLUDED.test(path));
  const excluded = candidates.filter((path) => EXCLUDED.test(path));
  const actions = [];
  for (const path of included) {
    const source = join(legacy, path); const target = join(root, ".Nilo", "knowledge", "legacy", path);
    actions.push({ action: (await exists(target)) ? "preserve" : "copy", path: `.harness/${path}`, target: `.Nilo/knowledge/legacy/${path}`, sha256: sha256(await readFile(source)) });
  }
  for (const path of excluded) actions.push({ action: "exclude", path: `.harness/${path}`, reason: "runtime-or-sensitive" });
  const copyActions = actions.filter((entry) => entry.action === "copy");
  if (!apply) return { applied: false, idempotent: copyActions.length === 0, actions, policy: "copy-only; legacy remains untouched" };
  if (!copyActions.length) return { applied: true, idempotent: true, actions, backup: null };
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${sha256(JSON.stringify(actions)).slice(0, 12)}`;
  const backup = join(root, ".Nilo", "runtime", "migrations", "legacy-harness", id);
  const manifest = { schema_version: "1.0.0", migration: "legacy-harness-to-nilo", project: root, created_at: new Date().toISOString(), entries: [] };
  for (const item of copyActions) {
    const target = underRoot(root, safeRelativePath(item.target)); const existed = await exists(target);
    const backupPath = join(backup, "before", item.target);
    if (existed) { await mkdir(resolve(backupPath, ".."), { recursive: true }); await cp(target, backupPath); }
    await mkdir(resolve(target, ".."), { recursive: true }); await cp(join(root, item.path), target);
    if (sha256(await readFile(target)) !== item.sha256) throw new Error(`LEGACY_MIGRATION_HASH_MISMATCH: ${item.target}`);
    manifest.entries.push({ target: item.target, existed, sha256: item.sha256, backup: existed ? relative(backup, backupPath).replaceAll("\\", "/") : null });
  }
  manifest.manifest_sha256 = sha256(manifest);
  await writeJsonAtomic(join(backup, "manifest.json"), manifest);
  return { applied: true, idempotent: false, actions, backup };
}

export async function rollbackLegacyHarnessMigration({ project = ".", backup, apply = false } = {}) {
  const root = await resolveProject(project); const base = join(root, ".Nilo", "runtime", "migrations", "legacy-harness");
  const resolved = resolve(backup ?? ""); if (!resolved.startsWith(resolve(base))) throw new Error("LEGACY_MIGRATION_BACKUP_INVALID");
  const manifest = await readJson(join(resolved, "manifest.json")); const actions = manifest.entries.map((entry) => ({ target: entry.target, action: entry.existed ? "restore" : "remove-created" }));
  if (!apply) return { applied: false, backup: resolved, actions };
  for (const entry of [...manifest.entries].reverse()) {
    const target = underRoot(root, safeRelativePath(entry.target));
    if (entry.existed) await cp(join(resolved, entry.backup), target); else await rm(target, { force: true });
  }
  await writeFile(join(resolved, "rollback-receipt.json"), `${JSON.stringify({ rolled_back_at: new Date().toISOString(), actions }, null, 2)}\n`);
  return { applied: true, backup: resolved, actions };
}
