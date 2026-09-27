import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export async function createFileSafely(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.nilo-${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx");
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await copyFile(temporary, path, constants.COPYFILE_EXCL);
    await rm(temporary, { force: true });
    return true;
  } catch (error) {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
    if (error && typeof error === "object" && error.code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Añade al `.gitignore` de la raíz las entradas que falten, sin tocar el resto.
 * Devuelve si escribió algo.
 */
export async function mergeGitignore(root, entries) {
  const path = join(root, ".gitignore");
  let current = "";
  try { current = await readFile(path, "utf8"); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  const lines = new Set(current.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const missing = entries.filter((entry) => !lines.has(entry));
  if (!missing.length) return false;
  const separator = current && !current.endsWith("\n") ? "\n" : "";
  await writeFile(path, `${current}${separator}${missing.join("\n")}\n`, "utf8");
  return true;
}
