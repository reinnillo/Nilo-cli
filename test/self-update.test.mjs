import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { VERSION } from "#core/version";
import { applyUpdate, checkUpdate, installLocation } from "#runtime/self-update";

/**
 * U2 (1.0.22): `nilo update` consulta npm, instala en el mismo prefijo y dice qué
 * proyectos necesitan `upgrade`. El registro y npm se inyectan: ninguna prueba sale a la red.
 */

const [major, minor, patch] = VERSION.split(".").map(Number);
const NEWER = `${major}.${minor}.${patch + 1}`;

/** Un npm falso que registra cada llamada; `view` responde `latest` y `install` el código pedido. */
function fakeNpm({ latest = NEWER, view = 0, install = 0 } = {}) {
  const calls = [];
  const npm = async (args) => {
    calls.push(args);
    if (args[0] === "view") return view === 0 ? { code: 0, stdout: `"${latest}"\n`, stderr: "" } : { code: view, stdout: "", stderr: "npm error code ENOTFOUND\nnpm error network request failed" };
    if (args[0] === "install") return install === 0 ? { code: 0, stdout: "added 1 package", stderr: "" } : { code: install, stdout: "", stderr: "npm error code EACCES" };
    throw new Error(`npm inesperado: ${args.join(" ")}`);
  };
  return { npm, calls };
}

function fakeNode(version = NEWER) {
  const calls = [];
  return { calls, node: async (args) => { calls.push(args); return { code: 0, stdout: `Nilo ${version}\n`, stderr: "" }; } };
}

async function home(t) {
  const path = await mkdtemp(join(tmpdir(), "nilo-update-home-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return { NILO_HOME: path };
}

test("--check dice si el registro tiene una versión más nueva, igual o anterior", async (t) => {
  const env = await home(t);
  const newer = await checkUpdate({ env, npm: fakeNpm({ latest: NEWER }).npm });
  assert.deepEqual([newer.current, newer.latest, newer.update_available, newer.command], [VERSION, NEWER, true, "nilo update --apply"]);
  for (const latest of [VERSION, "0.0.1"]) {
    const same = await checkUpdate({ env, npm: fakeNpm({ latest }).npm });
    assert.equal(same.update_available, false, latest);
    assert.equal(same.command, undefined);
  }
});

test("el prefijo sale de la ubicación del CLI: global en POSIX y en Windows, npx y un checkout", () => {
  assert.deepEqual(installLocation("/home/a/.local/lib/node_modules/nilo-cli/bin/nilo.mjs", "linux"),
    { kind: "global", package_root: "/home/a/.local/lib/node_modules/nilo-cli", prefix: "/home/a/.local" });
  assert.deepEqual(installLocation("C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\nilo-cli\\bin\\nilo.mjs", "win32"),
    { kind: "global", package_root: "C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\nilo-cli", prefix: "C:\\Users\\a\\AppData\\Roaming\\npm" });
  assert.equal(installLocation("/home/a/.npm/_npx/0a1b/node_modules/nilo-cli/bin/nilo.mjs", "linux").kind, "npx");
  assert.equal(installLocation("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\nilo-cli\\bin\\nilo.mjs", "win32").kind, "npx");
  assert.equal(installLocation("/src/HARNESS/Nilo/bin/nilo.mjs", "linux").kind, "other");
  assert.equal(installLocation("/home/a/proyecto/node_modules/nilo-cli/bin/nilo.mjs", "linux").kind, "other", "POSIX global vive bajo lib/");
});

test("--apply instala en el prefijo del CLI, comprueba la versión nueva, enseña las notas y nombra los proyectos que necesitan upgrade", async (t) => {
  const env = await home(t);
  const prefix = await mkdtemp(join(tmpdir(), "nilo-update-prefix-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const packageRoot = process.platform === "win32" ? join(prefix, "node_modules", "nilo-cli") : join(prefix, "lib", "node_modules", "nilo-cli");
  await mkdir(join(packageRoot, "docs"), { recursive: true });
  await writeFile(join(packageRoot, "docs", "release-notes.md"), `# Notas\n\n## ${NEWER}\n\nLo nuevo.\n\n## ${VERSION}\n\nLo de antes.\n`);
  const project = await mkdtemp(join(tmpdir(), "nilo-update-project-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project, name: "Actualizable", scm: "none" }));

  const { npm, calls } = fakeNpm();
  const { node, calls: nodeCalls } = fakeNode();
  const result = await applyUpdate({ env, project, entry: join(packageRoot, "bin", "nilo.mjs"), npm, node });
  assert.equal(result.applied, true);
  assert.deepEqual(calls.at(-1), ["install", "-g", `nilo-cli@${NEWER}`, "--prefix", prefix]);
  assert.deepEqual(nodeCalls, [[join(packageRoot, "bin", "nilo.mjs"), "--version"]]);
  assert.match(result.notes, new RegExp(`^## ${NEWER.replaceAll(".", "\\.")}\\n\\nLo nuevo\\.$`));
  assert.deepEqual(result.projects, [{ root: project, version: VERSION, preview: `nilo upgrade --project ${project}`, apply: `nilo upgrade --project ${project} --apply` }]);
});

test("--apply desde npx no instala y dice npx nilo-cli@latest", async (t) => {
  const env = await home(t);
  const { npm, calls } = fakeNpm();
  const result = await applyUpdate({ env, entry: "/home/a/.npm/_npx/0a1b/node_modules/nilo-cli/bin/nilo.mjs", platform: "linux", npm, node: fakeNode().node });
  assert.equal(result.applied, false);
  assert.match(result.detail, /npx nilo-cli@latest/);
  assert.equal(calls.some((args) => args[0] === "install"), false);
});

test("sin red no se instala nada y el error lo dice", async (t) => {
  const env = await home(t);
  const { npm, calls } = fakeNpm({ view: 1 });
  await assert.rejects(applyUpdate({ env, entry: "/p/lib/node_modules/nilo-cli/bin/nilo.mjs", platform: "linux", npm, node: fakeNode().node }),
    /^Error: UPDATE-REGISTRY-UNREACHABLE: .*network request failed\. No se cambió nada$/);
  assert.equal(calls.some((args) => args[0] === "install"), false);
  assert.deepEqual(await readdir(env.NILO_HOME), [], "nada se escribe en NILO_HOME");
});

test("si npm install falla, el error lo dice, no se comprueba versión y Nilo no escribe nada", async (t) => {
  const env = await home(t);
  const { npm } = fakeNpm({ install: 1 });
  const { node, calls } = fakeNode();
  await assert.rejects(applyUpdate({ env, entry: "/p/lib/node_modules/nilo-cli/bin/nilo.mjs", platform: "linux", npm, node }), /UPDATE-INSTALL-FAILED: .*EACCES/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await readdir(env.NILO_HOME), []);
});

test("una sesión desatendida no instala: se niega antes de preguntar al registro", async (t) => {
  const env = { ...await home(t), NILO_UNATTENDED: "run-1" };
  const { npm, calls } = fakeNpm();
  await assert.rejects(applyUpdate({ env, entry: "/p/lib/node_modules/nilo-cli/bin/nilo.mjs", platform: "linux", npm, node: fakeNode().node }), /UPDATE-UNATTENDED/);
  assert.deepEqual(calls, []);
});

test("un CLI que no es una instalación global no se actualiza en su sitio", async (t) => {
  const env = await home(t);
  const { npm, calls } = fakeNpm();
  await assert.rejects(applyUpdate({ env, entry: "/src/HARNESS/Nilo/bin/nilo.mjs", platform: "linux", npm, node: fakeNode().node }), /UPDATE-NOT-GLOBAL: .*npm install -g nilo-cli/);
  assert.equal(calls.some((args) => args[0] === "install"), false);
});
