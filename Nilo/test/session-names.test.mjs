import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sessionName, sessionService } from "#agents/relay-state";

/**
 * El nombre de toda sesión que Nilo abre (N1, 12.2.0). En la lista de sesiones
 * en segundo plano del proveedor es lo único que se ve, y hasta 12.1.0 cada
 * llamador lo armaba sin el servicio (`nilo-peticion-REQ-…`, `nilo-relevo-2`):
 * no se sabía qué repo trabajaba. Ahora lo arma el adaptador con el servicio.
 */

test("el nombre lleva el servicio, el papel y, si lo hay, su número", () => {
  assert.equal(sessionName({ service: "rmh-auth", role: "peticiones", n: 2 }), "nilo-rmh-auth-peticiones-2");
  assert.equal(sessionName({ service: "rrhh", role: "peticiones" }), "nilo-rrhh-peticiones");
});

test("el servicio de un proyecto es el id de su project.name, o el de su carpeta si el nombre no da uno", async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-names-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = async (dir, name) => {
    await mkdir(join(parent, dir, ".Nilo"), { recursive: true });
    await writeFile(join(parent, dir, ".Nilo", "config.json"), JSON.stringify({ project: { name } }));
    return join(parent, dir);
  };
  assert.equal(await sessionService(await project("a", "Servicio RRHH")), "servicio-rrhh");
  assert.equal(await sessionService(await project("RRHH", "")), "rrhh");
});
