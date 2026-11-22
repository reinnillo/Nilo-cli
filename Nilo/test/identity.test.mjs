import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IDENTITY_ID, machineIdentity, machineIdentityPath, projectIdentity, readMachineIdentity, readProjectIdentity } from "#autonomy/identity";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo identity "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { NILO_HOME: join(directory, "nilo-home") };
  const project = join(directory, "proyecto");
  await mkdir(join(project, ".Nilo"), { recursive: true });
  await writeFile(join(project, ".Nilo", "config.json"), JSON.stringify({ project: { name: "ITResolve Núcleo" } }));
  return { directory, env, project };
}

test("la máquina recibe un id estable la primera vez y después sólo se lee (R1)", async (t) => {
  const { env } = await fixture(t);
  assert.equal(await readMachineIdentity(env), null, "leer no crea nada");
  const first = await machineIdentity(env, { host: "SRV-TacticalRMM.local" });
  assert.match(first.machine_id, IDENTITY_ID);
  assert.match(first.machine_id, /^srv-tacticalrmm-local-[0-9a-f]{6}$/);
  assert.deepEqual(await machineIdentity(env, { host: "otro-nombre" }), first, "otro hostname no cambia el id ya creado");
  assert.deepEqual(await readMachineIdentity(env), first);
  await writeFile(machineIdentityPath(env), JSON.stringify({ machine_id: "Mal Formado" }));
  await assert.rejects(readMachineIdentity(env), /IDENTITY-INVALID/);
});

test("el proyecto recibe un id con su nombre y moverlo de ruta lo conserva (R1)", async (t) => {
  const { directory, project } = await fixture(t);
  assert.equal(await readProjectIdentity(project), null);
  const identity = await projectIdentity(project);
  assert.match(identity.project_id, /^itresolve-nucleo-[0-9a-f]{6}$/);
  assert.equal(identity.name, "ITResolve Núcleo");
  const moved = join(directory, "otra", "ruta");
  await cp(project, moved, { recursive: true });
  await rm(project, { recursive: true, force: true });
  assert.deepEqual(await projectIdentity(moved), identity, "la identidad viaja con .Nilo");
  assert.deepEqual(await readProjectIdentity(moved), identity);
});
