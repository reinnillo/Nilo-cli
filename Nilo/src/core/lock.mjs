import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function withLock(lockRoot, name, operation, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const lockPath = join(lockRoot, `${name}.lock`);
  const owner = randomUUID();
  const started = Date.now();
  await mkdir(lockRoot, { recursive: true });
  while (true) {
    try {
      await mkdir(lockPath, { recursive: false });
      await writeFile(join(lockPath, "owner.json"), `${JSON.stringify({ owner, pid: process.pid, acquired_at: new Date().toISOString() })}\n`, "utf8");
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      try {
        const state = JSON.parse(await readFile(join(lockPath, "owner.json"), "utf8"));
        const age = Date.now() - Date.parse(state.acquired_at);
        if (Number.isFinite(age) && age > staleMs) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Un lock incompleto se considera vivo hasta staleMs/timeout para no robarlo durante su creación.
      }
      if (Date.now() - started >= timeoutMs) throw Object.assign(new Error(`Timeout adquiriendo lock ${name}`), { code: "LOCK-BUSY" });
      await pause(25);
    }
  }
  try {
    return await operation();
  } finally {
    try {
      const state = JSON.parse(await readFile(join(lockPath, "owner.json"), "utf8"));
      if (state.owner === owner) await rm(lockPath, { recursive: true, force: true });
    } catch {
      // No se borra un lock cuyo ownership no puede demostrarse.
    }
  }
}
