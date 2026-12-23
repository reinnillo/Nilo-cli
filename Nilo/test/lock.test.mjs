import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { withLock } from "#core/lock";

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
