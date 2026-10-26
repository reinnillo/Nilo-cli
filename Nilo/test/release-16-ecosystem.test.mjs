import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { containingProject, exists } from "#core/paths";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * M1 (16.0.0): un ecosistema 12.x–15.x tenía una instalación por servicio, el
 * localizador en la raíz (`.Nilo/ecosystem.json`) y la raíz de gobierno. Desde
 * 16.0.0 la raíz es la instalación: upgrade en la raíz archiva la de cada
 * servicio, el localizador y el gobierno, dice lo que cada servicio tenía
 * abierto, quita la integración de agente de los servicios y deja los
 * servicios como repos bajo la raíz. Rollback lo devuelve.
 */

const REQ = "REQ-20261010-0a1b2c3d";

async function ecosistema(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-m1-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.NILO_HOME = join(root, ".home");
  await mkdir(join(root, ".Nilo"), { recursive: true });
  await writeFile(join(root, ".Nilo", "ecosystem.json"), `${JSON.stringify({ schema_version: "2.0.0", ecosystem_id: "acme",
    governance_root: "_governance", discovery: "descendant-projects" }, null, 2)}\n`);
  await mkdir(join(root, "_governance", ".Nilo", "knowledge"), { recursive: true });
  await writeFile(join(root, "_governance", ".Nilo", "knowledge", "config.json"), `${JSON.stringify({ schema_version: "3.0.0",
    mode: "ecosystem", id: "acme", ecosystem_root: "..", authority_root: ".", discovery: "descendant-projects" }, null, 2)}\n`);
  const services = {};
  for (const name of ["billing", "rrhh"]) {
    const path = join(root, name);
    await mkdir(join(path, "src"), { recursive: true });
    await applyInstallPlan(await buildInstallPlan({ project: path, name, scm: "none", docsProfile: "minimal" }));
    // Un servicio de un ecosistema de antes: su config decía el modo.
    const configPath = join(path, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    await writeFile(configPath, `${JSON.stringify({ ...config, knowledge: { mode: "ecosystem", discovery: "ancestor-locator" } }, null, 2)}\n`);
    services[name] = path;
  }
  await addAuthorizedWorkItem({ project: services.billing, id: "COBRO", goal: "Cobrar la nómina desde billing", risk: "low",
    readSet: ["src/**"], writeSet: ["src/cobro.mjs"], acceptance: ["El cobro existe"], tests: ['node -e "process.exit(0)"'] });
  await mkdir(join(services.rrhh, ".Nilo", "requests", "inbox"), { recursive: true });
  await writeFile(join(services.rrhh, ".Nilo", "requests", "inbox", `${REQ}.json`), `${JSON.stringify({ id: REQ, status: "SENT", kind: "feature",
    from: { service: "billing" }, to: { service: "rrhh" }, summary: "Alta de empleados por API", units: [] })}\n`);
  return { root, services };
}

test("upgrade en un servicio de un ecosistema de antes manda a la raíz, y en la raíz sin instalar, a instalarla", async (t) => {
  const { root, services } = await ecosistema(t);
  await assert.rejects(applyUpgrade({ project: services.billing }),
    (error) => /^Error: UPGRADE-ECOSYSTEM-SERVICE: /.test(String(error)) && error.message.includes(root) && /nilo upgrade --apply --project/.test(error.message));
  await assert.rejects(applyUpgrade({ project: root }),
    (error) => /UPGRADE-ECOSYSTEM-ROOT-INSTALL: /.test(error.message) && /nilo init --project/.test(error.message));
  // La CLI llega a ese mensaje aunque la raíz no sea todavía una instalación.
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), "upgrade", "--project", root], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /UPGRADE-ECOSYSTEM-ROOT-INSTALL/);
});

test("upgrade en la raíz instalada archiva las instalaciones de los servicios, el localizador y el gobierno, y dice lo abierto; rollback lo devuelve", async (t) => {
  const { root, services } = await ecosistema(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "acme", scm: "none", docsProfile: "minimal" }));
  const billingConfig = await readFile(join(services.billing, ".Nilo", "config.json"), "utf8");
  const preview = await applyUpgrade({ project: root });
  const { ecosystem } = preview.legacy_16;
  assert.deepEqual(ecosystem.services.map(({ path, name }) => [path, name]), [["billing", "billing"], ["rrhh", "rrhh"]]);
  assert.deepEqual(ecosystem.services[0].open_units.map(({ id }) => id), ["COBRO"]);
  assert.deepEqual(ecosystem.services[1].open_requests.map(({ id, side }) => [id, side]), [[REQ, "recibida"]]);
  assert.match(ecosystem.next, /work:add/);
  assert.equal(await exists(join(services.billing, ".Nilo", "config.json")), true, "el preview no escribe nada");

  const applied = await applyUpgrade({ project: root, apply: true });
  for (const service of Object.values(services)) {
    assert.equal(await exists(join(service, ".Nilo")), false, `${service}: su instalación sale`);
    assert.equal(await exists(join(service, "AGENTS.md")), false);
    const local = JSON.parse(await readFile(join(service, ".claude", "settings.local.json"), "utf8").catch(() => "{}"));
    assert.doesNotMatch(JSON.stringify(local), /\.Nilo/, `${service}: sin hooks de Nilo`);
  }
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-16", "services", "billing", "config.json"), "utf8"), billingConfig);
  assert.equal(await exists(join(root, ".Nilo", "ecosystem.json")), false);
  assert.equal(await exists(join(root, "_governance", ".Nilo")), false);
  assert.ok(await exists(join(root, ".Nilo", "runtime", "legacy-16", "governance", "_governance", ".Nilo", "knowledge", "config.json")));
  // Los servicios son de la instalación de la raíz.
  assert.equal(await containingProject(join(services.billing, "src")), root);
  assert.equal((await applyUpgrade({ project: root })).idempotent, true, "un segundo upgrade no archiva nada");

  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(join(services.billing, ".Nilo", "config.json"), "utf8"), billingConfig);
  assert.ok(await exists(join(root, ".Nilo", "ecosystem.json")));
});
