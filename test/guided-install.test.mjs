import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { INSTALLER_PACKAGE_ENV, createGuidedInstall, guidedCliSource, inspectGuidedRequirements, installAgentCli, installGuidedCli, npmInstallCommand } from "#install/guided";
import { AGENT_PROVIDERS } from "#install/agent-providers";
import { VERSION } from "#core/version";
import { applyInstallPlan } from "#install/install";

async function project(t) {
  const path = await mkdtemp(join(tmpdir(), "nilo guiado "));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("los requisitos no confunden una herramienta instalada con una sesión iniciada", async () => {
  const runner = async (executable) => ({ available: executable !== "npm", version: "v22.0.0" });
  const result = await inspectGuidedRequirements({ runner, sessionProbe: async () => "unknown" });
  assert.equal(result.node.state, "available");
  assert.equal(result.npm.state, "missing");
  assert.equal(result.claude.state, "available");
  assert.equal(result.codex.state, "available");
  assert.equal(result.claude.session, "unknown");
  assert.equal(result.codex.session, "unknown");
});

test("la sesión sólo se muestra detectada cuando la comprobación del proveedor lo acredita", async () => {
  const runner = async () => ({ available: true, version: "v22.0.0" });
  const result = await inspectGuidedRequirements({ runner, sessionProbe: async (name) => name === "claude" ? "credentials-present" : "unknown" });
  assert.equal(result.claude.session, "credentials-present");
  assert.equal(result.codex.session, "unknown");
});

test("la instalación del CLI usa la versión de Nilo y verifica el resultado", async () => {
  const calls = [];
  const installed = await installGuidedCli({
    env: {},
    runInstall: async (source) => { calls.push(source); },
    runner: async () => ({ available: true, version: VERSION }),
  });
  assert.deepEqual(calls, [{ kind: "registry", spec: `nilo-cli@${VERSION}` }]);
  assert.equal(installed.version, VERSION);
  await assert.rejects(installGuidedCli({ env: {}, runInstall: async () => {}, runner: async () => ({ available: true, version: "0.0.0" }) }), /verificar/i);
  await assert.rejects(installGuidedCli({ env: {}, runInstall: async () => { throw new Error("sin permisos"); } }), /sin permisos/);
});

async function tarball(t, { name = `nilo-cli-${VERSION}.tgz`, sidecar = true, dir } = {}) {
  const folder = dir ?? await project(t);
  const path = join(folder, name);
  await writeFile(path, "contenido del paquete");
  const sha = createHash("sha256").update("contenido del paquete").digest("hex");
  if (sidecar === true) await writeFile(`${path}.sha256`, `${sha}  ${name}\n`);
  else if (typeof sidecar === "string") await writeFile(`${path}.sha256`, sidecar);
  return { path, sha };
}

test("el instalador puede instalar el tarball de la release, sólo si es el de esta versión y cuadra con su huella", async (t) => {
  const { path, sha } = await tarball(t);
  const env = { [INSTALLER_PACKAGE_ENV]: path };
  const source = await guidedCliSource({ env });
  assert.deepEqual(source, { kind: "tarball", spec: path, sha256: sha });
  const calls = [];
  await installGuidedCli({ source, env, runInstall: async (value) => { calls.push(value); }, runner: async () => ({ available: true, version: VERSION }) });
  assert.deepEqual(calls, [source]);

  const invalid = async (value) => assert.rejects(guidedCliSource({ env: { [INSTALLER_PACKAGE_ENV]: value } }), { code: "NILO_INSTALLER_PACKAGE_INVALID" });
  await invalid(`nilo-cli-${VERSION}.tgz`);
  await invalid((await tarball(t, { name: "nilo-cli-0.0.1.tgz" })).path);
  await invalid((await tarball(t, { sidecar: false })).path);
  await invalid((await tarball(t, { sidecar: `${"0".repeat(64)}  nilo-cli-${VERSION}.tgz\n` })).path);
  await invalid(join(await project(t), `nilo-cli-${VERSION}.tgz`));
  const percent = join(await project(t), "100%", `nilo-cli-${VERSION}.tgz`);
  await invalid(percent);
});

test("si el tarball cambia entre la confirmación y la instalación, no se instala", async (t) => {
  const { path } = await tarball(t);
  const env = { [INSTALLER_PACKAGE_ENV]: path };
  const source = await guidedCliSource({ env });
  await writeFile(path, "otro contenido");
  await writeFile(`${path}.sha256`, `${createHash("sha256").update("otro contenido").digest("hex")}  x\n`);
  let ran = false;
  await assert.rejects(installGuidedCli({ source, env, runInstall: async () => { ran = true; } }), { code: "NILO_INSTALLER_PACKAGE_INVALID" });
  assert.equal(ran, false);
});

test("la orden de npm pasa por cmd en Windows con la ruta del tarball entre comillas", () => {
  const tgz = { kind: "tarball", spec: "C:\\Users\\Ana López\\Mis pruebas\\nilo-cli-1.2.1.tgz", sha256: "x" };
  const win = npmInstallCommand(tgz, { platform: "win32", comSpec: "C:\\Windows\\cmd.exe" });
  assert.equal(win.command, "C:\\Windows\\cmd.exe");
  assert.deepEqual(win.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(win.args[3], /^"npm\.cmd install --global .* "C:\\Users\\Ana López\\Mis pruebas\\nilo-cli-1\.2\.1\.tgz""$/);
  assert.equal(win.options.windowsVerbatimArguments, true);
  const posix = npmInstallCommand({ kind: "registry", spec: "nilo-cli@1.2.1" }, { platform: "linux" });
  assert.deepEqual([posix.command, posix.args.at(-1)], ["npm", "nilo-cli@1.2.1"]);
  assert.throws(() => npmInstallCommand({ kind: "registry", spec: "nilo-cli@latest && calc" }, { platform: "linux" }), { code: "NILO_INSTALLER_PACKAGE_INVALID" });
});

test("preparar y cancelar no modifican el proyecto; confirmar instala el plan mostrado", async (t) => {
  const root = await project(t);
  await writeFile(join(root, "AGENTS.md"), "Instrucciones existentes\n");
  const flow = createGuidedInstall();
  const preview = await flow.preview({ project: root });
  assert.equal(preview.scm, "none");
  assert.ok(preview.actions.some((a) => a.path === "AGENTS.md"));
  assert.deepEqual(await readdir(root), ["AGENTS.md"]);
  flow.cancel();
  await assert.rejects(flow.confirm(), /plan/);
  assert.deepEqual(await readdir(root), ["AGENTS.md"]);
  await flow.preview({ project: root });
  const result = await flow.confirm();
  assert.ok(result.created.includes(".Nilo/config.json"));
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /^Instrucciones existentes/);
  await assert.rejects(flow.confirm(), /plan/);
});

test("la vista previa distingue instrucciones nuevas de instrucciones existentes", async (t) => {
  const root = await project(t);
  const flow = createGuidedInstall();
  let preview = await flow.preview({ project: root });
  assert.equal(preview.actions.find((a) => a.path === "AGENTS.md").action, "create");
  assert.equal(preview.actions.find((a) => a.path === "CLAUDE.md").action, "create");
  flow.cancel();
  await writeFile(join(root, "AGENTS.md"), "Reglas propias\n");
  preview = await flow.preview({ project: root });
  assert.equal(preview.actions.find((a) => a.path === "AGENTS.md").action, "replace");
});

test("una instalación existente de otra versión se revisa como actualización antes de aplicar", async (t) => {
  const root = await project(t);
  await applyInstallPlan(await (await import("#install/install")).buildInstallPlan({ project: root, scm: "none" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.product.version = "1.0.22";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const flow = createGuidedInstall({ env: { ...process.env, NILO_HOME: join(root, "home-test") } });
  const preview = await flow.preview({ project: root });
  assert.equal(preview.operation, "upgrade");
  assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).product.version, "1.0.22");
  const result = await flow.confirm();
  assert.equal(result.applied, true);
  assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).product.version, VERSION);
});

test("una actualización rechaza un cambio en datos existentes antes de escribir", async (t) => {
  const root = await project(t);
  await applyInstallPlan(await (await import("#install/install")).buildInstallPlan({ project: root, scm: "none" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")); manifest.product.version = "1.0.22";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const flow = createGuidedInstall({ env: { ...process.env, NILO_HOME: join(root, "home-test") } });
  await flow.preview({ project: root });
  await writeFile(join(root, ".Nilo", "OWNER.md"), "cambio posterior\n");
  await assert.rejects(flow.confirm(), /cambi[oó]|revis/i);
  assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).product.version, "1.0.22");
});

test("una actualización no sigue ajustes de agente que apuntan fuera del proyecto", async (t) => {
  const root = await project(t);
  const outside = await project(t);
  await applyInstallPlan(await (await import("#install/install")).buildInstallPlan({ project: root, scm: "none" }));
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")); manifest.product.version = "1.0.22";
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal(await realpath(join(root, ".claude")), join(await realpath(root), ".claude"));
  await rm(join(root, ".claude"), { recursive: true, force: true });
  try { await symlink(outside, join(root, ".claude"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return t.skip("el sistema no permite enlaces de prueba"); throw error; }
  const flow = createGuidedInstall({ env: { ...process.env, NILO_HOME: join(root, "home-test") } });
  await assert.rejects(flow.preview({ project: root }), /enlace|fuera/i);
  assert.deepEqual(await readdir(outside), []);
});

test("una instalación existente de la misma versión conserva la configuración y los archivos ajenos", async (t) => {
  const root = await project(t);
  await applyInstallPlan(await (await import("#install/install")).buildInstallPlan({ project: root, scm: "none" }));
  const config = await readFile(join(root, ".Nilo", "config.json"), "utf8");
  await writeFile(join(root, "propio.txt"), "no reemplazar\n");
  const flow = createGuidedInstall();
  const preview = await flow.preview({ project: root });
  assert.equal(preview.actions.find((a) => a.path === ".Nilo/config.json").action, "preserve");
  await flow.confirm();
  assert.equal(await readFile(join(root, ".Nilo", "config.json"), "utf8"), config);
  assert.equal(await readFile(join(root, "propio.txt"), "utf8"), "no reemplazar\n");
});

test("los cambios después de la vista previa obligan a revisar otro plan", async (t) => {
  const root = await project(t);
  const flow = createGuidedInstall();
  await flow.preview({ project: root });
  await writeFile(join(root, "AGENTS.md"), "Nuevas instrucciones\n");
  await assert.rejects(flow.confirm(), /cambi[oó]|revis/i);
  assert.deepEqual(await readdir(root), ["AGENTS.md"]);
  await flow.preview({ project: root });
  await flow.confirm();
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /^Nuevas instrucciones/);
});

test("un cambio en un fichero que se combina también invalida el plan", async (t) => {
  const root = await project(t);
  await writeFile(join(root, ".gitignore"), "original\n");
  const flow = createGuidedInstall();
  await flow.preview({ project: root });
  await writeFile(join(root, ".gitignore"), "contenido nuevo\n");
  await assert.rejects(flow.confirm(), /cambi[oó]|revis/i);
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "contenido nuevo\n");
});

test("un cambio en los ajustes del agente también invalida la confirmación", async (t) => {
  const root = await project(t);
  await mkdir(join(root, ".claude"));
  const settings = join(root, ".claude", "settings.local.json");
  await writeFile(settings, "{}\n");
  const flow = createGuidedInstall();
  await flow.preview({ project: root });
  await writeFile(settings, '{"model":"otro"}\n');
  await assert.rejects(flow.confirm(), /cambi[oó]|revis/i);
  assert.equal(await readFile(settings, "utf8"), '{"model":"otro"}\n');
});

test("una revisión cancelada mientras se calcula no deja un plan confirmable", async (t) => {
  const root = await project(t);
  const flow = createGuidedInstall();
  const preparing = flow.preview({ project: root });
  flow.cancel();
  await assert.rejects(preparing, /cancelada/);
  await assert.rejects(flow.confirm(), /plan/);
  assert.deepEqual(await readdir(root), []);
});

test("un fallo permite revisar y reintentar sin afirmar que terminó", async (t) => {
  const root = await project(t);
  const flow = createGuidedInstall({ apply: async () => { throw new Error("sin permisos"); } });
  await flow.preview({ project: root });
  await assert.rejects(flow.confirm(), /sin permisos/);
  await assert.rejects(flow.confirm(), /plan/);
  assert.deepEqual(await readdir(root), []);
});

test("después de un fallo parcial, el nuevo plan conserva lo que ya quedó escrito", async (t) => {
  const root = await project(t);
  let first = true;
  const flow = createGuidedInstall({ apply: async (plan) => {
    if (first) {
      first = false;
      await mkdir(join(root, ".Nilo"));
      await writeFile(join(root, ".Nilo", "OWNER.md"), "datos preservados\n");
      throw new Error("fallo parcial");
    }
    return applyInstallPlan(plan);
  } });
  await flow.preview({ project: root });
  await assert.rejects(flow.confirm(), /fallo parcial/);
  const retry = await flow.preview({ project: root });
  assert.equal(retry.actions.find((a) => a.path === ".Nilo/OWNER.md").action, "preserve");
  await flow.confirm();
  assert.equal(await readFile(join(root, ".Nilo", "OWNER.md"), "utf8"), "datos preservados\n");
});

test("instala el paquete oficial de cada agente con sus scripts, y sólo esos paquetes", async () => {
  for (const provider of Object.values(AGENT_PROVIDERS).filter(({ kind }) => kind === "cli")) {
    const calls = [];
    const result = await installAgentCli(provider.id, { runInstall: async (source) => { calls.push(source); }, runner: async (command) => ({ available: command === provider.command, version: "9.9.9" }) });
    assert.deepEqual(calls, [{ kind: "agent", spec: provider.npmPackage }]);
    assert.equal(result.version, "9.9.9");
    const posix = npmInstallCommand({ kind: "agent", spec: provider.npmPackage }, { platform: "linux" });
    assert.ok(!posix.args.includes("--ignore-scripts"), `${provider.id} necesita sus scripts de instalación`);
    assert.equal(posix.args.at(-1), provider.npmPackage);
  }
  assert.ok(npmInstallCommand({ kind: "registry", spec: "nilo-cli@1.2.1" }, { platform: "linux" }).args.includes("--ignore-scripts"));
  for (const spec of ["left-pad", "@openai/codex && calc", "nilo-cli@1.2.1"]) {
    assert.throws(() => npmInstallCommand({ kind: "agent", spec }, { platform: "linux" }), { code: "NILO_INSTALLER_PACKAGE_INVALID" });
  }
  await assert.rejects(installAgentCli("otro"), { code: "NILO_AGENT_PROVIDER_UNKNOWN" });
  await assert.rejects(installAgentCli("claudeApp"), { code: "NILO_AGENT_PROVIDER_KIND" }, "una app no se instala con npm");
  await assert.rejects(installAgentCli("codex", { runInstall: async () => {}, runner: async () => ({ available: false }) }), /Comprobar de nuevo/);
});

test("los requisitos comprueban cada agente con el comando de su definición", async () => {
  const asked = [];
  const report = await inspectGuidedRequirements({ platform: "linux", runner: async (command) => { asked.push(command); return { available: false }; }, sessionProbe: async () => "unknown" });
  for (const provider of Object.values(AGENT_PROVIDERS).filter(({ kind }) => kind === "cli")) {
    assert.ok(asked.includes(provider.command));
    assert.equal(report[provider.id].state, "missing");
  }
  // La app de Claude es la vía sin terminal de Windows; en Linux no se ofrece.
  assert.deepEqual(report.providers.map(({ id }) => id), ["claude", "codex"]);
  assert.equal(report.claudeApp, undefined);
  assert.match(report.nodeRequirement, /^>=\d+\.\d+\.\d+$/);
  assert.equal(report.platform, "linux");
});

// Quien no programa trabaja desde la app del modelo (1.3.0): en Windows es la primera opción, se detecta por el
// esquema de enlaces que registra y su sesión no se afirma, porque no se puede comprobar desde fuera.
test("en Windows la app de Claude es el primer agente, se detecta por su esquema y su sesión no se afirma", async () => {
  const probed = [];
  const appProbe = async (protocol) => { probed.push(protocol); return true; };
  const report = await inspectGuidedRequirements({ platform: "win32", runner: async () => ({ available: false }), sessionProbe: async () => "unknown", appProbe });
  assert.deepEqual(report.providers.map(({ id, kind }) => [id, kind]), [["claudeApp", "app"], ["claude", "cli"], ["codex", "cli"]]);
  assert.deepEqual(probed, ["claude"]);
  assert.deepEqual(report.claudeApp, { state: "available", version: null, session: "unverifiable" });
  const missing = await inspectGuidedRequirements({ platform: "win32", runner: async () => ({ available: false }), sessionProbe: async () => "unknown", appProbe: async () => false });
  assert.equal(missing.claudeApp.state, "missing");
});
