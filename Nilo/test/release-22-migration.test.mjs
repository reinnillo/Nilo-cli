import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { applyUpgrade } from "#install/migrations";
import { readMachineIdentity, readProjectIdentity } from "#autonomy/identity";

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo upgrade 22 "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "ITResolve", scm: "none" }));
  return { root: await resolveProject(created), env: { NILO_HOME: join(directory, "nilo-home") } };
}

test("un proyecto de 21.7.0 sube sin perder sus probes ni sus contratos, con su identidad y su máquina registrada, y se le dice qué dependía de --host (U1)", async (t) => {
  const { root, env } = await project(t);
  // Lo que dejó 21.7.0: una sonda local, una tomada por ssh, un hallazgo que la cita y un contrato externo.
  const probes = join(root, ".Nilo", "exploration", "probes");
  await mkdir(probes, { recursive: true });
  const local = { schema_version: "1.0.0", id: "ports-0a1b2c3d", type: "ports", host: "local", platform: "linux", status: "ok", params: {}, finished_at: "2026-11-01T10:00:00.000Z" };
  const remote = { ...local, id: "ports-9f8e7d6c", host: "tactical" };
  await writeFile(join(probes, `${local.id}.json`), JSON.stringify(local));
  await writeFile(join(probes, `${remote.id}.json`), JSON.stringify(remote));
  const findings = join(root, ".Nilo", "exploration", "findings");
  await mkdir(findings, { recursive: true });
  await writeFile(join(findings, "H-001.json"), JSON.stringify({ schema_version: "1.0.0", id: "H-001", status: "open", severity: "alta", evidence: [{ probe: remote.id }] }));
  const contracts = join(root, ".Nilo", "knowledge", "external-contracts");
  await mkdir(contracts, { recursive: true });
  await writeFile(join(contracts, "INVENTARIO.json"), JSON.stringify({ id: "INVENTARIO", contract_sha256: "a".repeat(64) }));
  const before = { probes: [await readFile(join(probes, `${local.id}.json`), "utf8"), await readFile(join(probes, `${remote.id}.json`), "utf8")],
    contract: await readFile(join(contracts, "INVENTARIO.json"), "utf8") };

  const preview = await applyUpgrade({ project: root, env });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/identity.json" && entry.action === "create"));
  assert.equal(await readProjectIdentity(root), null, "el preview no escribe nada");
  assert.equal(await readMachineIdentity(env), null);

  const applied = await applyUpgrade({ project: root, apply: true, env });
  const identity = await readProjectIdentity(root);
  assert.match(identity.project_id, /^itresolve-[0-9a-f]{6}$/);
  assert.equal(applied.machine.machine_id, (await readMachineIdentity(env)).machine_id, "la máquina queda registrada");
  assert.deepEqual(applied.release_22.remote_probes.probes.map((probe) => [probe.id, probe.host]), [[remote.id, "tactical"]]);
  assert.deepEqual(applied.release_22.remote_probes.findings, ["H-001"]);
  assert.match(applied.release_22.remote_probes.detail, /hub:join[\s\S]*initiative:share/);
  assert.equal(applied.release_22.hub.status, "not-joined");
  assert.match(applied.release_22.hub.next, /nilo hub:join --remote URL --project /);
  // Nada de lo que había se pierde.
  assert.deepEqual([await readFile(join(probes, `${local.id}.json`), "utf8"), await readFile(join(probes, `${remote.id}.json`), "utf8")], before.probes);
  assert.equal(await readFile(join(contracts, "INVENTARIO.json"), "utf8"), before.contract);
  // Subir otra vez no cambia la identidad.
  await applyUpgrade({ project: root, apply: true, env });
  assert.deepEqual(await readProjectIdentity(root), identity);
});
