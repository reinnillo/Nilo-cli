import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveProject } from "#core/paths";
import { t } from "#core/texts";

export async function filesystemDoctor(project = ".") {
  const root = await resolveProject(project);
  const probeRoot = join(root, ".Nilo", "runtime", "filesystem-probe");
  const id = randomUUID();
  const source = join(probeRoot, `${id}.tmp`);
  const destination = join(probeRoot, `${id}.renamed`);
  const lock = join(probeRoot, `${id}.lock`);
  const errors = [];
  const warnings = [];
  try {
    await mkdir(probeRoot, { recursive: true });
    const handle = await open(source, "wx");
    await handle.writeFile("atomic-probe", "utf8"); await handle.sync(); await handle.close();
    await rename(source, destination);
    if (await readFile(destination, "utf8") !== "atomic-probe") errors.push(t("temporary+rename no preservó contenido"));
    await mkdir(lock);
    try { await mkdir(lock); errors.push(t("lock de directorio permitió dos ganadores")); } catch (error) {
      if (error.code !== "EEXIST") errors.push(`lock probe: ${error.message}`);
    }
    const syncRoots = Object.entries(process.env).filter(([key, value]) => /^(OneDrive|Dropbox|GoogleDrive)/i.test(key) && value)
      .map(([, value]) => resolve(value));
    if (syncRoots.some((candidate) => !relative(candidate, root).startsWith(".."))) {
      warnings.push(t("workspace bajo carpeta sincronizada; vigilar locks, temporales y conflictos durante migraciones"));
    }
  } catch (error) { errors.push(error.message); }
  finally { await rm(source, { force: true }); await rm(destination, { force: true }); await rm(lock, { recursive: true, force: true }); }
  return { ok: errors.length === 0, root, atomic_rename: errors.length === 0, directory_lock: errors.length === 0, errors, warnings };
}
