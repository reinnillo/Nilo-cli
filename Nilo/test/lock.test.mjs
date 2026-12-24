import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { SYSTEM_IO, withLock } from "#core/lock";

const MINUTE = 60_000;
/** Lo que deja un proceso que muere al tomar el lock: su directorio, sin un dueño del que leer la fecha. */
const OWNERLESS = {
  "sin owner.json": null,
  "owner.json vacío": "",
  "owner.json a medias": '{"owner":"a","pid":1,"acq',
  "owner.json sin fecha": '{"owner":"a","pid":1}',
  "owner.json con una fecha que no lo es": '{"owner":"a","acquired_at":"ayer"}',
  "owner.json nulo": "null",
};

async function leftover(t, owner, ageMs) {
  const root = await mkdtemp(join(tmpdir(), "nilo-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "lease.lock");
  await mkdir(path);
  if (owner !== null) await writeFile(join(path, "owner.json"), owner, "utf8");
  const at = new Date(Date.now() - ageMs);
  await utimes(path, at, at);
  return { root, path };
}

// LK1 (1.7.1, #103): la edad sólo se leía de owner.json, así que un lock cuyo dueño murió antes de escribirlo
// no caducaba nunca y todo comando que lo pedía daba LOCK-BUSY hasta que alguien lo borraba a mano.
for (const [name, owner] of Object.entries(OWNERLESS)) {
  test(`LK1: un lock viejo ${name} caduca y el siguiente lo toma; uno reciente se respeta`, async (t) => {
    const old = await leftover(t, owner, MINUTE);
    assert.equal(await withLock(old.root, "lease", async () => "hecho", { timeoutMs: 200 }), "hecho");
    assert.equal(await exists(old.path), false, "quien lo tomó lo suelta");

    const recent = await leftover(t, owner, 0);
    await assert.rejects(withLock(recent.root, "lease", async () => "robado", { timeoutMs: 100 }), { code: "LOCK-BUSY" });
    assert.equal(await exists(recent.path), true, "puede estar creándose: no se le quita a nadie");
  });
}

test("LK1: con dueño legible manda su fecha, no la del directorio", async (t) => {
  const owner = (ageMs) => JSON.stringify({ owner: "otro", pid: 1, acquired_at: new Date(Date.now() - ageMs).toISOString() });
  const alive = await leftover(t, owner(0), MINUTE);
  await assert.rejects(withLock(alive.root, "lease", async () => "robado", { timeoutMs: 100 }), { code: "LOCK-BUSY" });
  assert.equal(JSON.parse(await readFile(join(alive.path, "owner.json"), "utf8")).owner, "otro");
  const stale = await leftover(t, owner(MINUTE), 0);
  assert.equal(await withLock(stale.root, "lease", async () => "hecho", { timeoutMs: 200 }), "hecho");
});

// LK2 (1.7.4): la fecha se escribía al entrar y nadie la renovaba, así que un trabajo más largo que la caducidad perdía su lock.
test("LK2: un dueño vivo que tarda más que la caducidad conserva su lock, y al soltarlo no deja nada", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let inside = 0;
  const work = (milliseconds) => async () => {
    inside += 1;
    assert.equal(inside, 1, "dos dentro a la vez");
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
    inside -= 1;
  };
  const long = withLock(root, "lease", work(2500), { staleMs: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await Promise.all([long, withLock(root, "lease", work(0), { staleMs: 1000, timeoutMs: 10_000 })]);
  assert.deepEqual(await readdir(root), []);
});

test("LK2: lo retirado espera su plazo y se borra al retirar otro; lo reciente se conserva", async (t) => {
  const { root } = await leftover(t, JSON.stringify({ owner: "muerto", pid: 1, acquired_at: new Date(Date.now() - MINUTE).toISOString() }), MINUTE);
  await mkdir(join(root, "otro.lock.antiguo.retired"));
  await withLock(root, "lease", async () => {});
  assert.deepEqual((await readdir(root)).sort(), ["lease.lock.muerto.retired", "otro.lock.antiguo.retired"]);
  const later = { ...SYSTEM_IO, now: () => Date.now() + 25 * 60 * MINUTE };
  await mkdir(join(root, "lease.lock"));
  await writeFile(join(root, "lease.lock", "owner.json"), "", "utf8");
  await withLock(root, "lease", async () => {}, { io: later });
  assert.deepEqual(await readdir(root), []);
});
