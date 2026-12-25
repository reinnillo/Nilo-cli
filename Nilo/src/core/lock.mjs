import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { WINDOWS_BUSY } from "#core/json";

/** Lo que el lock pide al sistema. Se inyecta para recorrer los intercalados con un modelo (`test/lock-interleaving`). */
export const SYSTEM_IO = {
  mkdir, open, readFile, readdir, rename, rm, stat,
  now: () => Date.now(),
  pause: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  every(milliseconds, task) {
    const timer = setInterval(task, milliseconds);
    timer.unref();
    return () => clearInterval(timer);
  },
};

/** Un lock retirado se conserva este plazo: mientras exista, quien lo vio caducado y llega tarde no puede llevarse el nuevo. */
const RETIRED_KEEP_MS = 24 * 60 * 60_000;
/** Cuánto insiste el dueño en soltar el suyo: en Windows no se renombra una carpeta mientras otro lee su fichero. */
const RELEASE_MS = 2000;
const RETIRED = ".retired";
const OWNER_ID = /^[\w-]{1,64}$/;

const ownerFile = (lockPath) => join(lockPath, "owner.json");
const retiredPath = (lockPath, id) => `${lockPath}.${id}${RETIRED}`;
const exists = (io, path) => io.stat(path).then(() => true, () => false);

/**
 * De quién es el lock tomado y cuánto lleva sin renovarse. Sin un dueño legible, su identidad y su fecha son las de
 * su carpeta, leídas a la vez (LK1, 1.7.1): quien muere entre crearla y firmarla no deja otra cosa. `null` si no se
 * puede saber: lo acaban de soltar, o el sistema no dejó leerlo, y en la duda está vivo.
 */
async function observe(io, lockPath) {
  let unsigned = false;
  try {
    const state = JSON.parse(await io.readFile(ownerFile(lockPath), "utf8"));
    const acquired = Date.parse(state.acquired_at);
    if (Number.isFinite(acquired) && OWNER_ID.test(state.owner)) return { id: state.owner, age: io.now() - acquired, unsigned };
  } catch (error) {
    unsigned = error.code === "ENOENT";
    if (error.code && !unsigned) return null;
  }
  try {
    const info = await io.stat(lockPath, { bigint: true });
    return { id: `${info.ino}-${info.birthtimeNs}`, age: io.now() - Number(info.mtimeMs), unsigned };
  } catch { return null; }
}

/** Borra los retirados que ya cumplieron su plazo. */
async function sweep(io, lockRoot) {
  for (const name of (await io.readdir(lockRoot).catch(() => [])).filter((entry) => entry.endsWith(RETIRED))) {
    const path = join(lockRoot, name);
    try { if (io.now() - (await io.stat(path)).ctimeMs > RETIRED_KEEP_MS) await io.rm(path, { recursive: true, force: true }); } catch { /* otro lo está borrando */ }
  }
}

/**
 * Quita el lock caducado de `id` en un solo paso: lo renombra a un nombre que sólo sale de ese dueño. Quien llega
 * tarde encuentra el destino ocupado y el renombrado falla, así que nunca se lleva el lock que otro acaba de tomar.
 */
async function retire(io, lockPath, id) {
  try { await io.rename(lockPath, retiredPath(lockPath, id)); } catch { return false; /* otro lo retiró, o está en uso: se espera como a cualquiera */ }
  await sweep(io, dirname(lockPath));
  return true;
}

const signature = (owner, at) => `${JSON.stringify({ owner, pid: process.pid, acquired_at: new Date(at).toISOString() })}\n`;

/** Lo que tiene quien entró: renueva su fecha mientras trabaja y sabe si alguien pudo darlo por caducado. */
class Holding {
  constructor(io, lockPath, owner, handle, staleMs, at) {
    Object.assign(this, { io, lockPath, owner, handle, staleMs, renewed: at, suspect: false, renewal: null, stop: () => {} });
  }

  /** Más de media caducidad sin renovar: otro pudo verlo caducado, o está a punto. */
  measure() { if (this.io.now() - this.renewed > this.staleMs / 2) this.suspect = true; return this.suspect; }

  beat() {
    this.stop = this.io.every(Math.max(1, Math.floor(this.staleMs / 6)), () => { this.renewal ??= this.renew().finally(() => { this.renewal = null; }); });
  }

  // Por el fichero abierto, no por su ruta: si otro retiró este lock, no se escribe sobre el suyo.
  async renew() {
    const at = this.io.now();
    try { await this.handle.write(signature(this.owner, at), 0, "utf8"); } catch { return; }
    this.measure();
    this.renewed = at;
  }

  async release() {
    const { io, lockPath, owner } = this;
    this.stop();
    await this.renewal;
    await this.handle.close().catch(() => {});
    // Si nadie pudo darlo por caducado sigue siendo suyo. Si no, sólo se suelta lo que lleva su firma.
    if (this.measure()) {
      const state = await io.readFile(ownerFile(lockPath), "utf8").then(JSON.parse).catch(() => null);
      if (state?.owner !== owner) return;
    }
    const retired = retiredPath(lockPath, owner);
    for (const started = io.now(); ;) {
      try { await io.rename(lockPath, retired); break; } catch (error) {
        if (error.code === "ENOENT" || io.now() - started >= RELEASE_MS || await exists(io, retired)) return;
        await io.pause(5);
      }
    }
    // Se borra al momento sólo si nadie lo busca por este nombre; si no, espera su plazo como cualquier retirado.
    if (!this.suspect) await io.rm(retired, { recursive: true, force: true }).catch(() => {});
  }
}

/** Entra quien crea `owner.json`: la carpeta sola no es de nadie, y sólo uno puede crear ese fichero dentro de ella. */
async function sign(io, lockPath, owner, staleMs) {
  let handle;
  try { handle = await io.open(ownerFile(lockPath), "wx"); } catch (error) {
    if (["EEXIST", "ENOENT"].includes(error.code)) return null;
    throw error;
  }
  const at = io.now();
  try { await handle.write(signature(owner, at), 0, "utf8"); } catch (error) { await handle.close().catch(() => {}); throw error; }
  return new Holding(io, lockPath, owner, handle, staleMs, at);
}

/** Un intento de entrar: lo que se tiene, o `null` si es de otro. */
async function attempt(io, lockPath, staleMs) {
  const began = io.now();
  try { await io.mkdir(lockPath, { recursive: false }); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const seen = await observe(io, lockPath);
    // Uno incompleto también es vivo hasta staleMs: puede estar creándose.
    if (!seen || seen.age <= staleMs) return null;
    // Una carpeta abandonada sin firmar no hay que quitarla: se firma. Una firmada se retira y se vuelve a intentar.
    if (!seen.unsigned) return await retire(io, lockPath, seen.id) ? attempt(io, lockPath, staleMs) : null;
  }
  const holding = await sign(io, lockPath, randomUUID(), staleMs);
  if (!holding || io.now() - began <= staleMs / 2) return holding;
  // Tardó tanto en firmar que otro pudo retirar la carpeta entre medias: no se da por tomado.
  holding.suspect = true;
  await holding.release();
  return null;
}

/**
 * Corre `operation` con el lock `name`, que sólo tiene uno a la vez. El dueño renueva su fecha mientras trabaja; si
 * muere, caduca a los `staleMs`. Quien bloquea el proceso (git síncrono) no puede renovar: pide un `staleMs` mayor
 * que lo que tarda.
 */
export async function withLock(lockRoot, name, operation, { timeoutMs = 5000, staleMs = 30000, io = SYSTEM_IO } = {}) {
  const lockPath = join(lockRoot, `${name}.lock`);
  const started = io.now();
  await io.mkdir(lockRoot, { recursive: true });
  let holding = null;
  while (!holding) {
    let denied = null;
    // Windows niega el acceso un instante a lo que otro está renombrando: se espera, y si dura, el error es ése.
    try { holding = await attempt(io, lockPath, staleMs); } catch (error) {
      if (process.platform !== "win32" || !WINDOWS_BUSY.has(error.code)) throw error;
      denied = error;
    }
    if (holding) break;
    if (io.now() - started >= timeoutMs) throw denied ?? Object.assign(new Error(`Timeout adquiriendo lock ${name}`), { code: "LOCK-BUSY" });
    await io.pause(25);
  }
  holding.beat();
  try { return await operation(); } finally { await holding.release(); }
}
