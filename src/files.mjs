import { copyFile, mkdir, open, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export async function createFileSafely(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.project-harness-${randomUUID()}.tmp`;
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
