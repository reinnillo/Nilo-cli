import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectIdentity } from "#autonomy/identity";
import { hubPaths, readHubFile } from "#hub/hub";
import { initHub, joinHub } from "#hub/commands";
import { PINNED_DIRECTORY, publishHubContract, readHubContract, readPinnedHubContract } from "#hub/contracts";
import { initRepository } from "./support/git-repo.mjs";
import { twoMachines } from "./support/hub.mjs";

const DOCUMENT = { operation: "POST /api/agentes/inventario", request_response: "JSON con equipos y su estado", identity: "token de servicio por cabecera",
  authorization: "solo el servicio de ITResolve", network: "red privada entre servidores" };

test("un contrato publicado por quien expone se lee en otra máquina con la misma huella; uno alterado no valida (H3)", async (t) => {
  const data = await twoMachines(t, { projects: true });
  const git = initRepository(data.projectB);
  git("add", "-A"); git("commit", "-q", "-m", "tactical");
  await initHub({ remote: data.remote, project: data.projectA, env: data.a });
  await joinHub({ remote: data.remote, project: data.projectB, env: data.b });
  const { project_id: exposer } = await projectIdentity(data.projectB);

  // B expone su servicio: publica el contrato con la revisión de su código.
  await assert.rejects(publishHubContract({ project: data.projectB, id: "INVENTARIO", document: { ...DOCUMENT, identity: "password: hunter2-larguisima" }, env: data.b }), /HUB-SENSITIVE/);
  const published = await publishHubContract({ project: data.projectB, id: "INVENTARIO", document: DOCUMENT, env: data.b });
  assert.equal(published.status, "published");
  assert.equal(published.revision, git("rev-parse", "HEAD"));
  assert.equal((await publishHubContract({ project: data.projectB, id: "INVENTARIO", document: DOCUMENT, env: data.b })).status, "unchanged");
  assert.deepEqual((await readHubFile(data.b, `projects/${exposer}/card.json`)).exposes.map((entry) => [entry.id, entry.contract_sha256]),
    [["INVENTARIO", published.contract_sha256]], "la ficha del proyecto dice lo que expone");

  // A, que consume, lo lee del hub con la misma huella y lo ancla.
  const read = await readHubContract({ project: data.projectA, projectId: exposer, id: "INVENTARIO", pin: true, env: data.a });
  assert.equal(read.synced, true);
  assert.equal(read.contract.contract_sha256, published.contract_sha256);
  assert.deepEqual(read.contract.document, DOCUMENT);
  assert.equal((await readPinnedHubContract(data.projectA, exposer, "INVENTARIO")).contract_sha256, published.contract_sha256);

  // Otra revisión: el anclado no se pisa; se dice el cambio.
  await writeFile(join(data.projectB, "cambio.txt"), "v2\n");
  git("add", "cambio.txt"); git("commit", "-q", "-m", "v2");
  const republished = await publishHubContract({ project: data.projectB, id: "INVENTARIO", document: { ...DOCUMENT, network: "VPN" }, env: data.b });
  assert.equal(republished.status, "republished");
  const seen = await readHubContract({ project: data.projectA, projectId: exposer, id: "INVENTARIO", env: data.a });
  assert.deepEqual(seen.pinned, { contract_sha256: published.contract_sha256, revision: published.revision, drift: true });
  await assert.rejects(readHubContract({ project: data.projectA, projectId: exposer, id: "INVENTARIO", pin: true, env: data.a }), /HUB-CONTRACT-PINNED/);

  // Alterado en el clon de A, o en su anclado: no valida.
  const hubCopy = join(hubPaths(data.a).clone, "projects", exposer, "contracts", "INVENTARIO.json");
  const altered = JSON.parse(await readFile(hubCopy, "utf8"));
  await writeFile(hubCopy, JSON.stringify({ ...altered, document: { ...altered.document, authorization: "cualquiera" } }));
  await assert.rejects(readHubContract({ project: data.projectA, projectId: exposer, id: "INVENTARIO", env: data.a }), /HUB-CONTRACT-TAMPERED/);
  const pinnedPath = join(data.projectA, PINNED_DIRECTORY, exposer, "INVENTARIO.json");
  const pinned = JSON.parse(await readFile(pinnedPath, "utf8"));
  await writeFile(pinnedPath, JSON.stringify({ ...pinned, revision: "0".repeat(40) }));
  await assert.rejects(readPinnedHubContract(data.projectA, exposer, "INVENTARIO"), /HUB-CONTRACT-TAMPERED/);
});
