import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { discoverKnowledge } from "#knowledge/knowledge";
import { listEcosystemServices, serviceId, versionAtLeast } from "#knowledge/ecosystem";
import { ecosystemFixture } from "./support/ecosystem.mjs";

const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const services = async (project) => listEcosystemServices(await discoverKnowledge(project));

test("ecosystem:services lista cada servicio con su id, su ruta, su versión y si admite peticiones", async (t) => {
  const eco = await ecosystemFixture([
    { dir: "billing", name: "Billing Service" },
    { dir: "core", name: "core-data" },
    { dir: "legacy", name: "Legacy App", version: "10.0.0" },
  ]);
  t.after(eco.cleanup);
  const listing = await services(eco.paths.billing);
  assert.equal(listing.self, "billing-service");
  assert.equal(listing.ecosystem, "fixture-eco");
  const byId = Object.fromEntries(listing.services.map((service) => [service.id, service]));
  assert.deepEqual(Object.keys(byId).sort(), ["billing-service", "core-data", "legacy-app"]);
  assert.equal(byId["billing-service"].path, eco.paths.billing);
  assert.equal(byId["core-data"].requests, true);
  assert.equal(byId["legacy-app"].requests, false);
  assert.match(byId["legacy-app"].problem, /Nilo 10\.0\.0 no tiene buzón de peticiones \(desde 10\.1\.0\)/);
  assert.equal(byId["legacy-app"].nilo_version, "10.0.0");

  const run = spawnSync(process.execPath, [cli, "ecosystem:services", "--project", eco.paths.core], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).self, "core-data");
});

// #86: la raíz del ecosistema era un proyecto Nilo y escondía a todos los servicios que contiene.
test("una raíz de ecosistema que es proyecto no esconde a sus servicios, ni un servicio a los que anida", async (t) => {
  const eco = await ecosystemFixture([
    { dir: ".", name: "ITResolve" },
    { dir: "RRHH", name: "RRHH" },
    { dir: "core-data-service", name: "core-data-service" },
    { dir: "RRHH/nomina", name: "nomina" },
  ]);
  t.after(eco.cleanup);
  const expected = { itresolve: eco.root, rrhh: eco.paths.RRHH, "core-data-service": eco.paths["core-data-service"], nomina: eco.paths["RRHH/nomina"] };
  for (const [self, path] of Object.entries(expected)) {
    const listing = await services(path);
    assert.deepEqual(Object.fromEntries(listing.services.map((service) => [service.id, service.path])), expected, self);
    assert.equal(listing.self, self);
  }
});

test("dos servicios con el mismo id son ECOSYSTEM-SERVICE-DUPLICATE, también si sólo difieren en mayúsculas", async (t) => {
  const eco = await ecosystemFixture([{ dir: "a", name: "Payments" }, { dir: "b", name: "payments" }, { dir: "c", name: "Other" }]);
  t.after(eco.cleanup);
  await assert.rejects(services(eco.paths.c), (error) => error.message.startsWith("ECOSYSTEM-SERVICE-DUPLICATE: payments lo usan")
    && error.message.includes(eco.paths.a) && error.message.includes(eco.paths.b));
});

test("un proyecto standalone no tiene servicios: ECOSYSTEM-REQUIRED", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-standalone-services-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Solo", mode: "standalone", docsProfile: "minimal" }));
  await assert.rejects(services(root), /^Error: ECOSYSTEM-REQUIRED: /);
});

test("el id de un servicio es su nombre en minúsculas con la forma de LOWER_ID; uno que no cabe no da id", () => {
  assert.equal(serviceId("Billing Service"), "billing-service");
  assert.equal(serviceId("RMH-Marketing"), "rmh-marketing");
  assert.equal(serviceId("ab"), null);
  assert.equal(serviceId("--"), null);
  assert.equal(serviceId(undefined), null);
});

test("la versión mínima se compara por partes, y una ilegible no la cumple", () => {
  assert.equal(versionAtLeast("10.1.0", "10.1.0"), true);
  assert.equal(versionAtLeast("10.10.0", "10.1.0"), true);
  assert.equal(versionAtLeast("11.0.0", "10.1.0"), true);
  assert.equal(versionAtLeast("10.0.9", "10.1.0"), false);
  assert.equal(versionAtLeast("9.9.9", "10.1.0"), false);
  assert.equal(versionAtLeast(null, "10.1.0"), false);
  assert.equal(versionAtLeast("x", "10.1.0"), false);
});
