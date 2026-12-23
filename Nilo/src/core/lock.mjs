import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Cuánto lleva tomado un lock: desde la fecha de su dueño o, si no se puede leer,
 * desde la de su directorio (LK1, 1.7.1). Quien muere entre crear el directorio y
 * escribir `owner.json` no deja fecha; hasta 1.7.0 ese lock no caducaba nunca.
 */
async function lockAge(lockPath) {
  let acquired = NaN;
  try { acquired = Date.parse(JSON.parse(await readFile(join(lockPath, "owner.json"), "utf8")).acquired_at); } catch { /* sin dueño legible: vale la del directorio */ }
  if (Number.isFinite(acquired)) return Date.now() - acquired;
  try { return Date.now() - (await stat(lockPath)).mtimeMs; } catch { return 0; /* lo acaban de soltar: se vuelve a intentar */ }
}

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
      // Uno incompleto también es vivo hasta staleMs: puede estar creándose.
      if (await lockAge(lockPath) > staleMs) {
        try {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        } catch { /* otro lo está quitando: se espera como a cualquiera */ }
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
