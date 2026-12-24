// LK2 (1.7.4): quitar un lock caducado, tomarlo y soltarlo eran varios pasos, y entre dos de ellos otro proceso podía
// cambiar el lock. Aquí cada paso contra el disco espera su turno, y se recorren los órdenes posibles sobre un disco en
// memoria con las reglas de POSIX y con las de Windows: en ninguno puede haber dos dentro a la vez.
import test from "node:test";
import assert from "node:assert/strict";
import { posix } from "node:path";
import { withLock } from "#core/lock";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const MINUTE = 60_000;
const ROOT = "/locks";
const LOCK = "/locks/lease.lock";
const failure = (code) => Object.assign(new Error(code), { code });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Un disco mínimo: carpetas con identidad y fecha, y ficheros. Cada operación es un paso entero, como en el sistema. */
class Disk {
  constructor(windows) { this.windows = windows; this.nodes = new Map(); this.serial = 0; this.add(ROOT, "dir"); }

  add(path, type, at = NOW) {
    const node = { type, ino: BigInt(++this.serial), birthtimeNs: 1n, mtime: at, ctime: at, text: "", handles: 0 };
    this.nodes.set(path, node);
    return node;
  }

  children(path) { return [...this.nodes.keys()].filter((key) => key.startsWith(`${path}/`)); }

  mkdir(path) { if (this.nodes.has(path)) throw failure("EEXIST"); this.add(path, "dir"); }

  open(path) {
    const parent = this.nodes.get(posix.dirname(path));
    if (!parent) throw failure("ENOENT");
    if (this.nodes.has(path)) throw failure("EEXIST");
    parent.mtime = NOW;
    const node = this.add(path, "file");
    node.handles += 1;
    return node;
  }

  readFile(path) { const node = this.nodes.get(path); if (!node) throw failure("ENOENT"); return node.text; }

  stat(path) {
    const node = this.nodes.get(path);
    if (!node) throw failure("ENOENT");
    return { ino: node.ino, birthtimeNs: node.birthtimeNs, mtimeMs: node.mtime, ctimeMs: node.ctime };
  }

  rename(from, to) {
    if (!this.nodes.has(from)) throw failure("ENOENT");
    if (this.windows && this.children(from).some((key) => this.nodes.get(key).handles)) throw failure("EPERM");
    if (this.nodes.has(to)) {
      if (this.windows) throw failure("EPERM");
      if (this.children(to).length) throw failure("ENOTEMPTY");
    }
    const moved = [from, ...this.children(from)].map((key) => [to + key.slice(from.length), this.nodes.get(key), key]);
    for (const [, , key] of moved) this.nodes.delete(key);
    for (const [key, node] of moved) this.nodes.set(key, node);
    this.nodes.get(to).ctime = NOW;
  }

  rm(path) { for (const key of [...this.children(path), path]) this.nodes.delete(key); }
}

/** Da los turnos: cada paso de cada proceso se detiene en `step` hasta que el orden que se recorre lo elige. */
class Turns {
  constructor(disk) { this.disk = disk; this.waiting = new Map(); this.idle = new Set(); this.clocks = new Map(); }

  step(who, action) { return new Promise((resolve, reject) => { this.waiting.set(who, () => { try { resolve(action()); } catch (error) { reject(error); } }); }); }

  io(who) {
    const { disk } = this;
    const slash = (path) => path.replaceAll("\\", "/");
    const one = (name) => (...paths) => this.step(who, () => disk[name](...paths.filter((path) => typeof path === "string").map(slash)));
    return {
      stat: one("stat"), rename: one("rename"),
      readFile: (path) => this.step(who, () => disk.readFile(slash(path))),
      mkdir: (path, { recursive }) => (recursive ? Promise.resolve() : this.step(who, () => disk.mkdir(slash(path)))),
      readdir: async () => [],
      // Borrar una carpeta son dos pasos en cualquier sistema: lo de dentro y ella.
      rm: async (path) => {
        await this.step(who, () => { for (const key of disk.children(slash(path))) disk.rm(key); });
        await this.step(who, () => disk.rm(slash(path)));
      },
      open: async (path) => {
        const node = await this.step(who, () => disk.open(slash(path)));
        return { write: (text) => this.step(who, () => { node.text = text; }), close: async () => { node.handles = 0; } };
      },
      now: () => this.clocks.get(who) ?? NOW, every: () => () => {}, pause: () => { this.idle.add(who); return this.step(who, () => {}); },
    };
  }
}

const signed = (owner, ageMs) => JSON.stringify({ owner, pid: 1, acquired_at: new Date(NOW - ageMs).toISOString() });
const LEFTOVERS = {
  "caducado con dueño": (disk) => { disk.add(LOCK, "dir", NOW - MINUTE); disk.add(`${LOCK}/owner.json`, "file").text = signed("muerto", MINUTE); },
  "caducado sin firmar": (disk) => { disk.add(LOCK, "dir", NOW - MINUTE); },
  "caducado con la firma a medias": (disk) => { disk.add(LOCK, "dir", NOW - MINUTE); disk.add(`${LOCK}/owner.json`, "file").text = '{"owner":"mu'; },
  "libre": () => {},
};
/** El dueño sigue vivo, pero su proceso estuvo parado más que la caducidad: vuelve y lo suelta mientras otros lo quitan. */
const SLEEPER = "de un dueño que estuvo parado";

/** Una ejecución entera con el orden que da `choose`; devuelve cuántos llegaron a estar dentro a la vez. */
async function round({ windows, leftover, processes, choose, sleeper = false }) {
  const disk = new Disk(windows);
  leftover(disk);
  const turns = new Turns(disk);
  if (sleeper) turns.clocks.set(0, NOW - MINUTE);
  let inside = 0;
  let most = 0;
  let entered = 0;
  let running = processes;
  const errors = [];
  for (let who = 0; who < processes; who += 1) {
    const counts = !(sleeper && who === 0);
    withLock(ROOT, "lease", async () => {
      entered += 1;
      if (counts) { inside += 1; most = Math.max(most, inside); } else turns.clocks.delete(0);
      await turns.step(who, () => {});
      if (counts) inside -= 1;
    }, { io: turns.io(who), staleMs: MINUTE / 2, timeoutMs: 1 }).catch((error) => errors.push(error)).finally(() => { running -= 1; });
  }
  let steps = 0;
  while (running) {
    await settle();
    const ready = [...turns.waiting.keys()].sort();
    if (!ready.length) { if (running) await settle(); if (!turns.waiting.size && running) throw new Error("nadie tiene un paso pendiente"); continue; }
    // Quien espera su reintento cede el turno: si no, el orden daría vueltas en él para siempre.
    const active = ready.filter((who) => !turns.idle.has(who));
    // El que estuvo parado entra el primero: lo que se recorre es lo que pasa cuando vuelve.
    const who = turns.clocks.size ? 0 : choose(active.length ? active : ready, steps);
    const go = turns.waiting.get(who);
    turns.waiting.delete(who);
    turns.idle.clear();
    go();
    steps += 1;
    assert.ok(steps < 4000, "el orden no termina");
  }
  return { most, entered, errors, left: disk.nodes.has(LOCK) };
}

/** Azar repetible: el orden que falla se vuelve a dar con su semilla. */
function seeded(seed) {
  let state = seed * 2654435761 >>> 0;
  return () => { state = Math.imul(state ^ state >>> 15, 2246822519) + 0x9e3779b9 >>> 0; return (state ^ state >>> 13) >>> 0; };
}

/** Los órdenes que cambian de proceso en hasta tres momentos elegidos: ahí caben las carreras entre dos pasos. */
function* switches(limit) {
  for (let first = 0; first < limit; first += 1) for (let second = first + 1; second <= limit; second += 1) for (let third = second + 1; third <= limit + 1; third += 3) yield [first, second, third];
}

for (const windows of [false, true]) {
  for (const [name, leftover] of [...Object.entries(LEFTOVERS), [SLEEPER, () => {}]]) {
    test(`LK2: ${name}, con las reglas de ${windows ? "Windows" : "POSIX"}: en ningún orden entran dos a la vez, y todos entran`, async () => {
      const check = async (choose, order) => {
        const result = await round({ windows, leftover, processes: 3, choose, sleeper: name === SLEEPER });
        assert.equal(result.most, 1, `${order}: ${result.most} dentro a la vez`);
        assert.deepEqual([result.errors.map((error) => error.message), result.entered, result.left], [[], 3, false], order);
      };
      for (const points of switches(14)) {
        let current = 0;
        await check((ready, step) => {
          if (points.includes(step) || !ready.includes(current)) current = ready.find((who) => who > current) ?? ready[0];
          return current;
        }, `cambios en ${points.join(", ")}`);
      }
      for (let seed = 1; seed <= 600; seed += 1) {
        const random = seeded(seed);
        await check((ready) => ready[random() % ready.length], `semilla ${seed}`);
      }
    });
  }
}
