import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { PROJECT_RESOLUTION, runCli, usageEntries } from "#cli/cli";
import { containingProject, exists } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { sendRequest } from "#work/requests";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * Sobre qué proyecto trabaja un comando (P1, 12.2.0). Hasta 12.1.0 era la
 * carpeta que se pasara: desde una subcarpeta (el cwd de una sesión que hizo
 * `cd`), un comando la tomaba por proyecto y dejaba en ella su propio `.Nilo/`
 * (`rrhh-service/.Nilo/runtime/context/agents-*.json`), y fuera de toda
 * instalación fallaba con un ENOENT crudo después de crear `.Nilo/runtime/`.
 */

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const nilo = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });

async function temporary(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function installed(t) {
  const root = await temporary(t, "nilo-resolution-");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "rrhh", docsProfile: "minimal" }));
  return root;
}

/** Cada `.Nilo/` bajo `root` que no es el de su instalación. */
async function strayHarness(root) {
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      if (entry.name === ".Nilo") { if (directory !== root) found.push(path); continue; }
      if (entry.name !== "node_modules") await walk(path);
    }
  };
  await walk(root);
  return found;
}

test("desde cualquier subcarpeta de una instalación, el comando trabaja sobre ella y no deja .Nilo en la subcarpeta", async (t) => {
  const root = await installed(t);
  const deep = join(root, "rrhh-service", "src", "api");
  await mkdir(deep, { recursive: true });
  for (const cwd of [join(root, "rrhh-service"), deep]) {
    for (const args of [["next", "--compact"], ["claims"], ["status"], ["find", "config"], ["relay:status"]]) {
      const result = nilo(args, cwd);
      assert.equal(result.status, 0, `${args.join(" ")} desde ${cwd}: ${result.stderr}`);
    }
    // Con --project explícito a la subcarpeta, lo mismo.
    assert.equal(nilo(["next", "--project", cwd, "--compact"], root).status, 0);
  }
  assert.equal(await containingProject(deep), root);
  assert.deepEqual(await strayHarness(root), []);
});

// Sin la resolución, `mcp`, `dashboard` o `request:wait` arrancan de verdad y no vuelven: el plazo lo convierte en fallo.
test("fuera de toda instalación, cada comando que trata del proyecto falla con NILO-NOT-INSTALLED y no crea .Nilo", { timeout: 60_000 }, async (t) => {
  const outside = await temporary(t, "nilo-outside-");
  const { installing, optional } = PROJECT_RESOLUTION;
  const commands = [...new Set(usageEntries().map((entry) => entry.name))].filter((name) => !installing.has(name) && !optional.has(name));
  assert.ok(commands.length > 100, `se esperaban todos los comandos de la ayuda, hay ${commands.length}`);
  const answered = [];
  for (const command of commands) {
    const error = await runCli([command, "--project", outside]).then(() => null, (failure) => failure);
    if (error?.code !== "NILO-NOT-INSTALLED") answered.push(`${command}: ${error?.message ?? "sin error"}`);
  }
  assert.deepEqual(answered, []);
  assert.equal(await exists(join(outside, ".Nilo")), false);
  // El error dice dónde miró y cómo seguir.
  const result = nilo(["next"], outside);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NILO-NOT-INSTALLED: .* no está en ningún proyecto de Nilo.*nilo init --project/);
  assert.equal(await exists(join(outside, ".Nilo")), false);
});

test("los comandos que instalan trabajan en la carpeta pedida, y los que no tratan del proyecto la reciben tal cual", async (t) => {
  const outside = await temporary(t, "nilo-outside-");
  assert.equal(nilo(["guide"], outside).status, 0);
  assert.equal(nilo(["tools:status"], outside).status, 0);
  assert.equal(nilo(["owner:show"], outside).status, 0);
  // Un comando desconocido responde por su nombre, no por la carpeta.
  assert.match(nilo(["no:existe"], outside).stderr, /Comando desconocido: no:existe/);
  // Dentro de una instalación, init instala en la subcarpeta pedida (un servicio nuevo), no en la de fuera.
  const root = await installed(t);
  const service = join(root, "nuevo");
  await mkdir(service);
  assert.equal(nilo(["init", "--project", service, "--name", "nuevo", "--scm", "none", "--docs-profile", "minimal"], root).status, 0);
  assert.equal(await containingProject(service), service);
});

test("un repo anidado sin instalar y un .Nilo sin config.json no son la instalación de fuera", async (t) => {
  const root = await installed(t);
  const nested = join(root, "vendor-repo", "src");
  await mkdir(join(root, "vendor-repo", ".git"), { recursive: true });
  await mkdir(nested, { recursive: true });
  assert.equal(await containingProject(nested), null);
  assert.match(nilo(["next"], nested).stderr, /NILO-NOT-INSTALLED/);
  assert.equal(await exists(join(root, "vendor-repo", ".Nilo")), false);
  // La raíz de un ecosistema tiene .Nilo/ecosystem.json y no es una instalación.
  const { root: ecosystem, paths } = await ecosystemFixture([{ dir: "billing", name: "billing" }]);
  t.after(() => rm(ecosystem, { recursive: true, force: true }));
  assert.equal(await containingProject(join(ecosystem, "_governance")), null);
  assert.equal(await containingProject(join(paths.billing, "src")).catch(() => "no existe"), "no existe");
});

test("en un ecosistema, la sesión que hizo cd a una subcarpeta de su servicio lee su petición", async (t) => {
  const { root, paths } = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "rrhh", name: "rrhh" }]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const sent = await sendRequest({ project: paths.billing, to: "rrhh",
    spec: { kind: "feature", summary: "Alta de empleados por API", acceptance: ["POST /employees crea el empleado"] } });
  const sub = join(paths.rrhh, "rrhh-service");
  await mkdir(sub);
  const result = nilo(["request:show", "--id", sent.id], sub);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Alta de empleados por API/);
  assert.deepEqual(await strayHarness(paths.rrhh), []);
});
