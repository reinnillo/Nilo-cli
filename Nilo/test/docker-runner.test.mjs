import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { buildDockerInvocation, configureDockerQualityRunner, configuredQualityRunner, createDockerQualityRunner, dockerInvocationCapabilities, externalMountDestination, gitBinding, repairDockerQualityRunner, runnerConfigForUnit } from "#execution/execution";
import { dependencyLinkDeficits, mountFlagFor, mountScopeDeficits } from "#execution/mount-scope";
import { runnerDiagnostics } from "#execution/runner-diagnostics";
import { describeCliError } from "#cli/cli";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

// El runner Docker sólo existe con execution.isolation: docker (H1, 9.0.0): lo activa el propietario.
async function installWithDocker(root, name) {
  await applyInstallPlan(await buildInstallPlan({ project: root, name }));
  const path = join(root, ".Nilo", "config.json");
  const value = JSON.parse(await readFile(path, "utf8"));
  value.execution.isolation = "docker";
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const digest = "a".repeat(64);
const config = { execution: { isolation: "docker", runners: { docker: { executable: "docker", image: `harness-test@sha256:${digest}`,
  user: "65534:65534", cpus: 2, memory_mb: 1024, pids: 128, tmpfs_mb: 32, workspace_read_only: true,
  rootfs_read_only: true, no_new_privileges: true, cap_drop_all: true } } } };
const operation = { requested_executable: "npm.cmd", executable: "C:/host/npm.cmd", args: ["test"], cwd: "packages/core", network_policy: "deny" };

test("Docker runner construye argv sin shell, red y privilegios", () => {
  const invocation = buildDockerInvocation(config, operation, "C:/workspace/project");
  assert.equal(invocation.shell, false);
  assert.deepEqual(invocation.args.slice(0, 6), ["run", "--rm", "--network", "none", "--read-only", "--cap-drop"]);
  for (const required of ["ALL", "no-new-privileges", "--pids-limit", "--memory", "--cpus", "--user", "--mount", "--tmpfs", "--workdir"]) {
    assert.ok(invocation.args.includes(required), required);
  }
  // El executable es el entrypoint y tras la imagen sólo van sus argumentos (#44).
  assert.equal(invocation.args[invocation.args.indexOf("--entrypoint") + 1], "npm");
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf(config.execution.runners.docker.image) + 1), ["test"]);
});

test("el entrypoint de la imagen no reinterpreta el executable declarado (#44)", () => {
  const bun = { requested_executable: "bun", executable: "bun", args: ["run", "test"], cwd: ".", network_policy: "deny" };
  const invocation = buildDockerInvocation(config, bun, "C:/workspace/project");
  const image = invocation.args.indexOf(config.execution.runners.docker.image);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--entrypoint"), invocation.args.indexOf("--entrypoint") + 2), ["--entrypoint", "bun"]);
  assert.ok(invocation.args.indexOf("--entrypoint") < image);
  assert.deepEqual(invocation.args.slice(image + 1), ["run", "test"]);
  // El entrypoint es una flag de docker: no cuenta como credencial ni afloja nada.
  assert.deepEqual(dockerInvocationCapabilities(invocation),
    { enforces_network: true, isolates_credentials: true, confines_workspace: true });
});

test("Docker runner monta un hermano declarado, sólo para leerlo, sin abrir el workspace", () => {
  const withSibling = structuredClone(config);
  withSibling.execution.runners.docker.extra_mounts = [{ host_path: "../core-data-service", read_only: true }];
  const external = { ...operation, cwd: "../core-data-service/tests" };
  const invocation = buildDockerInvocation(withSibling, external, "C:/workspace/project");
  assert.ok(invocation.args.includes("type=bind,src=C:\\workspace\\core-data-service,dst=/c/workspace/core-data-service,readonly"));
  // Una config que nadie migró no abre el repo hermano a la escritura (L3, 11.0.0).
  const writable = structuredClone(config);
  writable.execution.runners.docker.extra_mounts = [{ host_path: "../core-data-service", read_only: false }];
  assert.throws(() => buildDockerInvocation(writable, external, "C:/workspace/project"),
    /DOCKER-EXTRA-MOUNT-WRITE-OUTSIDE-PROJECT: \.\.\/core-data-service.*request:send/);
  assert.equal(invocation.args[invocation.args.indexOf("--workdir") + 1], "/c/workspace/core-data-service/tests");
  assert.throws(() => buildDockerInvocation(config, external, "C:/workspace/project"), /DOCKER-EXTRA-MOUNT-REQUIRED/);
});

// #76: en /external/N quedaba colgado un symlink de node_modules hacia la ruta
// real del hermano (`file:/home/USER/page-components-service`). El contenedor lo
// ve ahora en su ruta del host, y no puede ocupar un directorio que ya usa.
test("un mount hermano se ve en el contenedor en su ruta del host, salvo donde el contenedor ya vive (#76)", () => {
  for (const [host, destination] of [["/home/user/page-components-service", "/home/user/page-components-service"],
    ["C:\\workspace\\sibling", "/c/workspace/sibling"], ["D:/repos/hermano/", "/d/repos/hermano"], ["/tmp/nilo-x/hermano", "/tmp/nilo-x/hermano"],
    ["/var/lib/jenkins/workspace/hermano", "/var/lib/jenkins/workspace/hermano"]]) {
    assert.equal(externalMountDestination(host), destination, host);
  }
  for (const host of ["/workspace/hermano", "/workspace", "/usr", "/tmp", "/home", "/", "/proc/self", "/nilo-ephemeral/x"]) {
    assert.throws(() => externalMountDestination(host), /DOCKER-EXTRA-MOUNT-DESTINATION-RESERVED/, host);
  }
});

test("Docker resuelve mounts desde gobierno y mantiene el worktree aislado como workspace", () => {
  const withSibling = structuredClone(config);
  withSibling.execution.runners.docker.extra_mounts = [{ host_path: "../core-data-service/app/routers", read_only: true }];
  const governanceRoot = "C:/workspace/governance";
  const isolatedRoot = "C:/workspace/governance/.git/nilo-candidates/candidate";
  const invocation = buildDockerInvocation(withSibling, operation, isolatedRoot, governanceRoot);
  assert.ok(invocation.args.includes("type=bind,src=C:\\workspace\\governance\\.git\\nilo-candidates\\candidate,dst=/workspace,readonly"));
  assert.ok(invocation.args.includes("type=bind,src=C:\\workspace\\core-data-service\\app\\routers,dst=/c/workspace/core-data-service/app/routers,readonly"));
  assert.equal(invocation.cwd, "C:\\workspace\\governance\\.git\\nilo-candidates\\candidate");
});

// #76: lo que Node resuelve desde la superficie de la unit también tiene que verse en el runner.
test("un enlace de node_modules que sale del proyecto sin mount es un déficit, en cualquier nivel que Node recorre", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-enlaces-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "proyecto");
  const hermano = join(parent, "hermano");
  await mkdir(hermano, { recursive: true });
  await mkdir(join(root, "apps", "web", "src"), { recursive: true });
  await mkdir(join(root, "apps", "web", "node_modules", "@x"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await mkdir(join(root, "libs", "propio"), { recursive: true });
  // En el paquete de la unit, bajo un scope; en la raíz, un enlace que no sale del proyecto.
  await symlink(hermano, join(root, "apps", "web", "node_modules", "@x", "y"), "junction");
  await symlink(join(root, "libs", "propio"), join(root, "node_modules", "propio"), "junction");
  const item = { id: "WEB", read_set: [], write_set: ["apps/web/src/**"] };
  const sinMount = await dependencyLinkDeficits(root, config, [item]);
  assert.deepEqual(sinMount.map(({ code, path, link }) => ({ code, path, link })),
    [{ code: "EXTERNAL-MOUNT-REQUIRED", path: "../hermano", link: "apps/web/node_modules/@x/y" }]);
  const conMount = structuredClone(config);
  conMount.execution.runners.docker.extra_mounts = [{ host_path: "../hermano", read_only: true }];
  assert.deepEqual(await dependencyLinkDeficits(root, conMount, [item]), []);
  // Una unit cuya superficie no pasa por apps/web no resuelve ese node_modules.
  assert.deepEqual(await dependencyLinkDeficits(root, config, [{ id: "LIB", read_set: [], write_set: ["libs/**"] }]), []);
  // Un enlace relativo que sale del proyecto sube desde /workspace en el runner: ningún mount lo arregla.
  // Crearlo en Windows exige privilegios de symlink; sin ellos, el caso no se puede montar aquí.
  const relativo = await symlink(join("..", "..", "hermano"), join(root, "node_modules", "relativo"), "dir").then(() => true, () => false);
  if (relativo) {
    assert.deepEqual((await dependencyLinkDeficits(root, conMount, [item])).map(({ code, path }) => ({ code, path })),
      [{ code: "EXTERNAL-LINK-RELATIVE", path: "../hermano" }]);
  }
});

test("el diagnóstico exige el mount read-only de lo externo que se lee, y nunca uno escribible", () => {
  const root = "C:/workspace/project";
  // Una unit anterior a 11.0.0 que escribía en el hermano: escribir fuera no es un mount que falte (L3, 11.0.0).
  const item = { id: "SIBLING", read_set: ["../core-data-service/src/**"], write_set: ["../core-data-service/src/result.mjs"] };
  const deficits = mountScopeDeficits(root, config, [item]);
  assert.deepEqual(deficits.map(({ code, mode, path }) => ({ code, mode, path })), [
    { code: "EXTERNAL-MOUNT-REQUIRED", mode: "read", path: "../core-data-service/src/**" },
  ]);
  assert.equal(mountFlagFor(deficits[0]), "--extra-mount ../core-data-service/src:read-only");
  assert.equal(mountFlagFor({ path: "../core-data-service/src/result.mjs", mode: "write" }), "--extra-mount ../core-data-service/src/result.mjs:read-only");
  const readOnly = structuredClone(config);
  readOnly.execution.runners.docker.extra_mounts = [{ host_path: "../core-data-service", read_only: true }];
  assert.deepEqual(mountScopeDeficits(root, readOnly, [item]), []);
});

test("Docker runner conecta PostgreSQL sólo por la red interna del lease", () => {
  const testService = { ...operation, network_policy: "allowlist", network_allowlist: ["postgres:5432"], test_service: {
    network: "nilo-test-abc", host: "postgres", port: 5432, credentials: { PGUSER: "nilo", PGPASSWORD: "secreto", PGDATABASE: "nilo_test" } } };
  const invocation = buildDockerInvocation(config, testService, "C:/workspace/project");
  assert.ok(invocation.args.includes("nilo-test-abc"));
  assert.ok(invocation.args.includes("PGPASSWORD=secreto"));
  const capabilities = dockerInvocationCapabilities(invocation);
  assert.equal(capabilities.enforces_network, true);
  assert.equal(capabilities.isolates_credentials, true);
});

test("quality:run elige Docker sólo con isolation: docker y una imagen fijada", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-default-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker default");
  const path = join(root, ".Nilo", "config.json");
  const enabled = JSON.parse(await readFile(path, "utf8"));
  enabled.execution.runners.docker.image = `harness-test@sha256:${digest}`;
  await writeFile(path, `${JSON.stringify(enabled, null, 2)}\n`);

  const automatic = await configuredQualityRunner(root);
  assert.equal(automatic.name, "docker");
  assert.equal(automatic.enforces_network, true);
  assert.equal(automatic.isolates_credentials, true);
  assert.equal(automatic.confines_workspace, true);

  enabled.execution.isolation = "host";
  await writeFile(path, `${JSON.stringify(enabled, null, 2)}\n`);
  assert.equal(await configuredQualityRunner(root), null, "en el host no hay runner aunque quede la imagen");
});

// Docker responde lo que respondería para una imagen presente en la máquina.
const dockerInspect = ({ repoDigests = [], exitCode = 0, stderr = "" } = {}) => async (executable, args) => {
  assert.equal(executable, "docker");
  assert.deepEqual(args.slice(0, 2), ["image", "inspect"]);
  const now = new Date().toISOString();
  return { exit_code: exitCode, stdout: `sha256:${digest}|${repoDigests.join(",")}\n`, stderr, started_at: now, finished_at: now };
};

test("configurar Docker exige apply, digest inmutable y conserva el perfil endurecido", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-configure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker configure");
  const invoke = dockerInspect();
  const preview = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`, invoke });
  assert.equal(preview.status, "preview");
  assert.equal(await configuredQualityRunner(root), null);
  const configured = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`, apply: true, invoke });
  assert.equal(configured.status, "configured");
  const runner = await configuredQualityRunner(root);
  assert.equal(runner.name, "docker");
  assert.equal(runner.confines_workspace, true);
});

test("configurar Docker valida y persiste mounts hermanos declarados", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-mount-"));
  const sibling = await mkdtemp(join(tmpdir(), "nilo-docker-sibling-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(sibling, { recursive: true, force: true })]));
  await installWithDocker(root, "Docker mount");
  const configured = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: relative(root, sibling).replaceAll("\\", "/"), read_only: true }], apply: true, invoke: dockerInspect() });
  assert.deepEqual(configured.runner.extra_mounts, [{ host_path: `../${basename(sibling)}`, read_only: true }]);
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: "../no-existe", read_only: true }], invoke: dockerInspect() }), /DOCKER-EXTRA-MOUNT-NOT-FOUND/);
});

// Una limpieza de Docker del host borra la imagen pineada y cada auditoría
// fallaba sin salida (#51). El digest de repo identifica el manifest: volver a
// descargar esa misma referencia no cambia lo que se registró.
test("quality:runner:repair descarga sólo la referencia ya pineada y no toca la configuración (#51)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker repair");
  const image = `harness-test@sha256:${digest}`;
  await configureDockerQualityRunner({ project: root, image, apply: true, invoke: dockerInspect() });
  const configPath = join(root, ".Nilo", "config.json");
  const before = await readFile(configPath, "utf8");
  const docker = ({ present = false, pullExit = 0 } = {}) => {
    const calls = [];
    const invoke = async (executable, args, options = {}) => {
      calls.push({ args, options });
      const now = new Date().toISOString();
      if (args[0] === "pull") {
        present = pullExit === 0;
        return { exit_code: pullExit, stdout: "", stderr: pullExit ? "Error response from daemon: pull access denied" : "", started_at: now, finished_at: now };
      }
      return present ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
        : { exit_code: 1, stdout: "", stderr: `Error: No such image: ${image}`, started_at: now, finished_at: now };
    };
    return { calls, invoke };
  };

  const preview = docker();
  const previewed = await repairDockerQualityRunner({ project: root, invoke: preview.invoke });
  assert.equal(previewed.status, "preview");
  assert.equal(previewed.pull, `docker pull ${image}`);
  assert.equal(preview.calls.some((call) => call.args[0] === "pull"), false);

  const missing = docker();
  const restored = await repairDockerQualityRunner({ project: root, apply: true, invoke: missing.invoke });
  assert.equal(restored.status, "restored");
  assert.equal(restored.image, image);
  assert.equal(restored.image_id, `sha256:${digest}`);
  const pull = missing.calls.find((call) => call.args[0] === "pull");
  assert.deepEqual(pull.args, ["pull", image]);
  // Un registro privado necesita las credenciales del cliente Docker del propietario.
  assert.ok(pull.options.environment.includes("HOME") && pull.options.environment.includes("DOCKER_CONFIG"));

  const present = docker({ present: true });
  assert.equal((await repairDockerQualityRunner({ project: root, apply: true, invoke: present.invoke })).status, "present");
  assert.equal(present.calls.some((call) => call.args[0] === "pull"), false);

  await assert.rejects(() => repairDockerQualityRunner({ project: root, apply: true, invoke: docker({ pullExit: 1 }).invoke }),
    (error) => /^DOCKER-IMAGE-PULL-FAILED: .*pull access denied/.test(error.message));
  assert.equal(await readFile(configPath, "utf8"), before);
});

test("quality:runner:repair no descarga un image id de build local: hay que reconstruirlo (#51)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-repair-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker repair local");
  await configureDockerQualityRunner({ project: root, image: "harness-local:dev", apply: true, invoke: dockerInspect() });
  const calls = [];
  const invoke = async (executable, args) => { calls.push(args); return { exit_code: 1, stdout: "", stderr: "No such image" }; };
  await assert.rejects(() => repairDockerQualityRunner({ project: root, apply: true, invoke }),
    (error) => /^DOCKER-IMAGE-NOT-PULLABLE: /.test(error.message) && /quality:runner:configure/.test(error.message));
  assert.equal(calls.some((args) => args[0] === "pull"), false);
});

// Calcular el digest a mano era el paso más hostil del flujo, y una imagen
// construida localmente ni siquiera tiene `REPO@sha256:`. Nilo lo resuelve y
// fija la referencia inmutable: la etiqueta nunca llega a config.json.
test("una etiqueta se acepta y se fija al digest que Docker reporta", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-tag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker tag");
  const publicado = await configureDockerQualityRunner({ project: root, image: "harness-test:20", apply: true,
    invoke: dockerInspect({ repoDigests: [`harness-test@sha256:${digest}`] }) });
  assert.equal(publicado.runner.image, `harness-test@sha256:${digest}`);
  assert.equal(publicado.verification.requested_image, "harness-test:20");
  assert.equal(publicado.verification.isolation_verified, true);
  assert.equal(publicado.verification.portable, true);

  const local = await configureDockerQualityRunner({ project: root, image: "construida-local:dev", apply: true,
    invoke: dockerInspect() });
  assert.equal(local.runner.image, `sha256:${digest}`);
  // El image id sólo existe en esta máquina y el reporte debe decirlo.
  assert.equal(local.verification.portable, false);
  assert.equal((await configuredQualityRunner(root)).confines_workspace, true);
});

// Antes esto escribía la configuración igual y el rechazo real llegaba recién al
// auditar, con el trabajo ya hecho.
test("una imagen que Docker no conoce se rechaza al configurar y no deja configuración", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-ausente-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker ausente");
  await assert.rejects(
    () => configureDockerQualityRunner({ project: root, image: "no-existe:1", apply: true,
      invoke: dockerInspect({ exitCode: 1, stderr: "No such image" }) }),
    /DOCKER-IMAGE-NOT-FOUND[\s\S]*docker build/,
  );
  assert.equal(await configuredQualityRunner(root), null);
  await assert.rejects(
    () => configureDockerQualityRunner({ project: root, image: "cualquiera:1", apply: true,
      invoke: dockerInspect({ exitCode: -1, stderr: "spawn docker ENOENT" }) }),
    /DOCKER-RUNNER-UNAVAILABLE/,
  );
});

test("Docker adapter sólo usa imagen local pinned y emite recibo verificable", async () => {
  const calls = [];
  const runner = createDockerQualityRunner(config, { invoke: async (executable, args, options) => {
    calls.push({ executable, args, options });
    const now = new Date().toISOString();
    return calls.length === 1
      ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now };
  } });
  const result = await runner.run(operation, "C:/workspace/project");
  assert.deepEqual(calls[0].args.slice(0, 3), ["image", "inspect", "--format"]);
  assert.equal(calls.some((entry) => entry.args.includes("pull")), false);
  assert.equal(result.enforcement.network, "none");
  assert.equal(result.enforcement.verified_local_image, true);
  assert.equal(result.enforcement.shell, false);
  assert.equal(result.enforcement.workspace_read_only, true);
  assert.equal(result.enforcement.entrypoint_overridden, true);
  assert.match(result.enforcement.invocation_sha256, /^[a-f0-9]{64}$/);
});

test("Docker adapter falla cerrado si la imagen pinned no está local", async () => {
  let calls = 0;
  const runner = createDockerQualityRunner(config, { invoke: async () => { calls += 1; return { exit_code: 1, stdout: "", stderr: "missing" }; } });
  await assert.rejects(runner.run(operation, "C:/workspace/project"), /LOCAL-PINNED-IMAGE-UNAVAILABLE/);
  assert.equal(calls, 1);
});

// El error a secas no decía qué imagen ni cómo salir, y el propietario acabó
// firmando cada unit sin runner (#51).
test("la imagen pineada ausente nombra la imagen y la salida de recuperación (#51)", async () => {
  const missing = async () => ({ exit_code: 1, stdout: "", stderr: "Error: No such image" });
  const image = config.execution.runners.docker.image;
  const error = await createDockerQualityRunner(config, { invoke: missing }).run(operation, "C:/workspace/project").catch((caught) => caught);
  assert.match(error.message, /^DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE: /);
  assert.ok(error.message.includes(image));
  const described = describeCliError(error, ["code:run:audit"]);
  assert.equal(described.code, "DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE");
  assert.equal(described.fix, "nilo tools:ensure runner --apply");

  const local = structuredClone(config);
  local.execution.runners.docker.image = `sha256:${digest}`;
  const built = await createDockerQualityRunner(local, { invoke: missing }).run(operation, "C:/workspace/project").catch((caught) => caught);
  assert.match(built.message, /^DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE: /);
  assert.match(built.message, /nilo tools:ensure runner --apply/, "Nilo rehace la imagen del proyecto desde su toolchain");
  assert.doesNotMatch(built.message, /quality:runner:repair/);
});

test("binding ignora sólo artefactos runtime generados y conserva cambios de producto", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".Nilo"));
  await writeFile(join(root, ".Nilo", "CURRENT.json"), "{}\n");
  await writeFile(join(root, ".Nilo", "HANDOFF.md"), "initial\n");
  await writeFile(join(root, ".Nilo", "context.lock.json"), "{}\n");
  await writeFile(join(root, "product.txt"), "initial\n");
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init"]); git(["config", "user.email", "harness@example.invalid"]); git(["config", "user.name", "Harness Test"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const before = gitBinding(root);
  await writeFile(join(root, ".Nilo", "CURRENT.json"), "{\"updated\":true}\n");
  await writeFile(join(root, ".Nilo", "HANDOFF.md"), "generated\n");
  await writeFile(join(root, ".Nilo", "context.lock.json"), "{\"updated\":true}\n");
  assert.equal(gitBinding(root).working_tree_sha256, before.working_tree_sha256);
  await writeFile(join(root, "product.txt"), "changed\n");
  assert.notEqual(gitBinding(root).working_tree_sha256, before.working_tree_sha256);
});

test("las capacidades del runner docker se leen de la invocación, no se declaran", () => {
  const runner = createDockerQualityRunner(config);
  // Las tres son las que `authorizeOperation` exige para el carril
  // `unit-local-isolated`. Sin ellas, quality:run moría con
  // EXTERNAL-AUTHORITY-REQUIRED y la CLI no expone `--grant`.
  assert.equal(runner.enforces_network, true);
  assert.equal(runner.isolates_credentials, true);
  assert.equal(runner.confines_workspace, true);
});

test("cada garantía que se retira de la invocación apaga su capacidad", () => {
  const invocation = buildDockerInvocation(config, operation, "C:/workspace/project");
  const { args, image } = invocation;
  const capabilities = (next) => dockerInvocationCapabilities({ args: next, image });
  assert.deepEqual(dockerInvocationCapabilities(invocation),
    { enforces_network: true, isolates_credentials: true, confines_workspace: true });

  const withoutNetwork = args.map((value, index) => args[index - 1] === "--network" ? "bridge" : value);
  assert.equal(capabilities(withoutNetwork).enforces_network, false);
  // Sin red aislada tampoco puede afirmarse que no alcance un metadata service.
  assert.equal(capabilities(withoutNetwork).isolates_credentials, false);

  for (const flag of ["--env", "-e", "--env-file"]) {
    assert.equal(capabilities([flag, "AWS_SECRET_ACCESS_KEY", ...args]).isolates_credentials, false, flag);
  }

  assert.equal(capabilities(args.filter((value) => value !== "--read-only")).confines_workspace, false);
  assert.equal(capabilities(args.map((value) => value.replace(",readonly", ""))).confines_workspace, false);
  const escapedWorkdir = args.map((value, index) => args[index - 1] === "--workdir" ? "/etc" : value);
  assert.equal(capabilities(escapedWorkdir).confines_workspace, false);
});

test("los argumentos del comando del contenedor no se leen como flags de docker", () => {
  // `node -e "..."` lleva un -e que no es el --env de docker. Escanear el argv
  // entero hacía fallar cerrada una corrida perfectamente aislada.
  const evaluated = { requested_executable: "node", executable: "node", args: ["-e", "process.exit(0)"], cwd: ".", network_policy: "deny" };
  const invocation = buildDockerInvocation(config, evaluated, "C:/workspace/project");
  assert.ok(invocation.args.includes("-e"));
  assert.equal(dockerInvocationCapabilities(invocation).isolates_credentials, true);
});

test("una invocación que no cumple lo declarado falla cerrado en vez de emitir recibo", async () => {
  // La sonda declara las tres capacidades; la invocación de esta operación
  // concreta pierde el confinamiento del workspace. Firmar el recibo afirmaría
  // un aislamiento que no ocurrió, así que la corrida falla cerrada.
  const degraded = { ...operation, cwd: "packages/leaky" };
  const runner = createDockerQualityRunner(config, {
    buildInvocation: (cfg, op, root) => {
      const invocation = buildDockerInvocation(cfg, op, root);
      if (op.cwd !== degraded.cwd) return invocation;
      return { ...invocation, args: invocation.args.filter((value) => value !== "--read-only") };
    },
    invoke: async () => {
      const now = new Date().toISOString();
      return { exit_code: 0, stdout: `sha256:${digest}
`, stderr: "", started_at: now, finished_at: now };
    },
  });
  assert.equal(runner.confines_workspace, true);
  await assert.rejects(() => runner.run(degraded, "C:/workspace/project"),
    /DOCKER-RUNNER-CAPABILITY-REGRESSION: confines_workspace/);
  // La misma operación sin degradar sí corre.
  await runner.run(operation, "C:/workspace/project");
});

test("el recibo registra las capacidades observadas en esa corrida", async () => {
  const runner = createDockerQualityRunner(config, { invoke: async (executable, args) => {
    const now = new Date().toISOString();
    return args[0] === "image"
      ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now };
  } });
  const result = await runner.run(operation, "C:/workspace/project");
  assert.deepEqual(result.enforcement.capabilities,
    { enforces_network: true, isolates_credentials: true, confines_workspace: true });
});

test("las capacidades miran todos los mounts: sólo un bind efímero o un tmpfs escriben bajo /workspace (#42)", () => {
  const invocation = buildDockerInvocation(config, operation, "C:/workspace/project");
  const { args, image } = invocation;
  const at = args.indexOf(image);
  const withFlags = (...extra) => ({ image, args: [...args.slice(0, at), ...extra, ...args.slice(at)] });
  const confined = (candidate) => dockerInvocationCapabilities(candidate).confines_workspace;
  // Un segundo bind read-write que aterriza en el proyecto lo abre, aunque el primero sea readonly.
  assert.equal(confined(withFlags("--mount", "type=bind,src=C:\\workspace\\project\\web,dst=/workspace/web")), false);
  // En sólo lectura, o fuera de /workspace, no.
  assert.equal(confined(withFlags("--mount", "type=bind,src=C:\\workspace\\project\\web,dst=/workspace/web,readonly")), true);
  assert.equal(confined(withFlags("--mount", "type=bind,src=C:\\workspace\\sibling,dst=/c/workspace/sibling")), true);
  // Un tmpfs bajo /workspace es memoria del contenedor, no el host.
  assert.equal(confined(withFlags("--tmpfs", "/workspace/node_modules/.vite-temp:rw,nosuid,size=64m")), true);
  // Una copia efímera de Nilo sí puede montarse read-write; cualquier otro directorio temporal no.
  const ephemeral = join(tmpdir(), "nilo-ephemeral-abc", "web");
  assert.equal(confined(withFlags("--mount", `type=bind,src=${ephemeral},dst=/workspace/web`)), true);
  assert.equal(confined(withFlags("--mount", `type=bind,src=${join(tmpdir(), "otra-cosa", "web")},dst=/workspace/web`)), false);
  assert.equal(confined(withFlags("--mount", "type=volume,src=datos,dst=/workspace/web")), false);
});

test("una ejecución que cambia el candidato en el host falla cerrada y no firma recibo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-mutated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "product.txt"), "initial\n");
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const now = () => new Date().toISOString();
  const runner = createDockerQualityRunner(config, { invoke: async (executable, args) => {
    if (args[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now(), finished_at: now() };
    await writeFile(join(root, "product.txt"), "cambiado por la prueba\n");
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now(), finished_at: now() };
  } });
  await assert.rejects(runner.run({ ...operation, cwd: "." }, root), /DOCKER-RUN-MUTATED-CANDIDATE: .*product\.txt/);
  // Sin cambios, el recibo informa lo que hizo la invocación.
  git(["checkout", "--", "product.txt"]);
  const quiet = createDockerQualityRunner(config, { invoke: async (executable, args) => ({ exit_code: 0,
    stdout: args[0] === "image" ? `sha256:${digest}\n` : "ok", stderr: "", started_at: now(), finished_at: now() }) });
  const result = await quiet.run({ ...operation, cwd: "." }, root);
  assert.equal(result.enforcement.workspace_read_only, true);
  assert.deepEqual(result.enforcement.scratch_paths, []);
  assert.deepEqual(result.enforcement.ephemeral_paths, []);
});

test("un mount extra dentro del proyecto aterriza en su ruta bajo /workspace y el hermano en su ruta del host (#42, #45, #76)", () => {
  const mixed = structuredClone(config);
  mixed.execution.runners.docker.extra_mounts = [
    { host_path: "../core-data-service", read_only: true },
    { host_path: "../project/rrhh-web/public", read_only: true },
  ];
  const invocation = buildDockerInvocation(mixed, { ...operation, cwd: "rrhh-web/public" }, "C:/workspace/project");
  assert.ok(invocation.args.includes("type=bind,src=C:\\workspace\\core-data-service,dst=/c/workspace/core-data-service,readonly"));
  assert.ok(invocation.args.includes("type=bind,src=C:\\workspace\\project\\rrhh-web\\public,dst=/workspace/rrhh-web/public,readonly"));
  assert.equal(invocation.args[invocation.args.indexOf("--workdir") + 1], "/workspace/rrhh-web/public");
  assert.equal(dockerInvocationCapabilities(invocation).confines_workspace, true);
  // Sobre un worktree aislado, el origen interno es el del candidato, no el del proyecto de gobierno.
  const isolated = buildDockerInvocation(mixed, operation, "C:/workspace/project/.git/nilo-candidates/c1", "C:/workspace/project");
  assert.ok(isolated.args.includes("type=bind,src=C:\\workspace\\project\\.git\\nilo-candidates\\c1\\rrhh-web\\public,dst=/workspace/rrhh-web/public,readonly"));
  // Uno read-write dentro del proyecto, si alguien lo escribe a mano, deja de acreditar el confinamiento.
  mixed.execution.runners.docker.extra_mounts[1].read_only = false;
  assert.equal(dockerInvocationCapabilities(buildDockerInvocation(mixed, operation, "C:/workspace/project")).confines_workspace, false);
});

test("configurar rechaza un mount read-write dentro del proyecto y propone scratch o ephemeral (#45)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-inner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker inner");
  await mkdir(join(root, "node_modules", ".vite-temp"), { recursive: true });
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: "node_modules/.vite-temp", read_only: false }], invoke: dockerInspect() }),
  /DOCKER-EXTRA-MOUNT-INSIDE-WORKSPACE-WRITABLE: .*--scratch RUTA.*RUTA:ephemeral/);
  const readOnly = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: "node_modules/.vite-temp", read_only: true }], invoke: dockerInspect() });
  assert.deepEqual(readOnly.runner.extra_mounts, [{ host_path: "node_modules/.vite-temp", read_only: true }]);
});

test("las cachés de node_modules reciben un tmpfs escribible en la raíz y en el --prefix (#45, #42)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-scratch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".gitignore"), "node_modules/\n");
  await mkdir(join(root, "node_modules", ".vite"), { recursive: true });
  await mkdir(join(root, "rrhh-web", "node_modules"), { recursive: true });
  await writeFile(join(root, "rrhh-web", "package.json"), "{}\n");
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const declared = structuredClone(config);
  // Una ruta declarada que Git no ignora no se crea: el proyecto no gana directorios.
  declared.execution.runners.docker.scratch_paths = ["coverage"];
  const now = () => new Date().toISOString();
  let run = null;
  const runner = createDockerQualityRunner(declared, { invoke: async (executable, args) => {
    if (args[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now(), finished_at: now() };
    run = args;
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now(), finished_at: now() };
  } });
  const npm = { requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" };
  const result = await runner.run(npm, root);
  const tmpfs = run.flatMap((flag, index) => flag === "--tmpfs" ? [run[index + 1].split(":")[0]] : []);
  for (const cache of [".vite-temp", ".vite", ".vitest", ".cache"]) {
    assert.ok(tmpfs.includes(`/workspace/node_modules/${cache}`), cache);
    assert.ok(tmpfs.includes(`/workspace/rrhh-web/node_modules/${cache}`), `rrhh-web ${cache}`);
  }
  assert.ok(tmpfs.includes("/tmp"));
  assert.equal(tmpfs.includes("/workspace/coverage"), false);
  // Sin modo explícito, runc copia el del directorio del host y el runner.user no-root no escribe (#48).
  const scratchOptions = run.flatMap((flag, index) => flag === "--tmpfs" && run[index + 1].startsWith("/workspace/") ? [run[index + 1]] : []);
  assert.ok(scratchOptions.length > 0);
  for (const options of scratchOptions) assert.ok(options.endsWith(",mode=1777"), options);
  assert.deepEqual(result.enforcement.scratch_skipped, [{ path: "coverage", reason: "Git no la ignora y Nilo no crea directorios del proyecto" }]);
  // Los puntos de montaje ignorados se crean vacíos; el candidato no cambia.
  assert.ok((await readFile(join(root, ".gitignore"), "utf8")).includes("node_modules"));
  await assert.rejects(readFile(join(root, "coverage")), /ENOENT/);
  assert.equal(result.enforcement.capabilities.confines_workspace, true);
  assert.equal(result.enforcement.workspace_read_only, true);
});

test("configurar suma --scratch y --extra-mount a lo que ya había", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-merge-"));
  const sibling = await mkdtemp(join(tmpdir(), "nilo-docker-merge-sibling-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(sibling, { recursive: true, force: true })]));
  await installWithDocker(root, "Docker merge");
  const siblingPath = relative(root, sibling).replaceAll("\\", "/");
  // Un hermano escribible se rechaza (L3, 11.0.0) sin escribir la config; de sólo lectura se suma.
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: siblingPath, read_only: false }], apply: true, invoke: dockerInspect() }),
  /DOCKER-EXTRA-MOUNT-WRITE-OUTSIDE-PROJECT: .*read-only.*request:send/);
  await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: siblingPath, read_only: true }], apply: true, invoke: dockerInspect() });
  const next = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    scratchPaths: ["node_modules/.vite-temp", ".turbo"], extraMounts: [], apply: true, invoke: dockerInspect() });
  assert.deepEqual(next.runner.extra_mounts, [{ host_path: siblingPath, read_only: true }]);
  assert.deepEqual(next.runner.scratch_paths, [".turbo", "node_modules/.vite-temp"]);
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    scratchPaths: ["../fuera"], invoke: dockerInspect() }), /DOCKER-SCRATCH-PATH-INVALID/);
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    scratchPaths: ["."], invoke: dockerInspect() }), /DOCKER-SCRATCH-PATH-INVALID/);
});

async function proyectoVite(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-ephemeral-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".gitignore"), "node_modules/\n");
  await mkdir(join(root, "rrhh-web", "src"), { recursive: true });
  await mkdir(join(root, "rrhh-web", "node_modules", "vite"), { recursive: true });
  await writeFile(join(root, "rrhh-web", "vite.config.js"), "export default {};\n");
  await writeFile(join(root, "rrhh-web", "src", "app.js"), "export const app = 1;\n");
  await writeFile(join(root, "rrhh-web", "node_modules", "vite", "index.js"), "module.exports = {};\n");
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  return root;
}

const mountsIn = (args) => args.flatMap((flag, index) => flag === "--mount" ? [args[index + 1]] : []);
const srcOf = (mount) => /src=([^,]+)/.exec(mount)[1];

test("una copia efímera deja escribir junto a la config sin tocar el host y se borra (#42)", async (t) => {
  const root = await proyectoVite(t);
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  const now = () => new Date().toISOString();
  let copy = null; let args = null;
  const runner = createDockerQualityRunner(ephemeral, { invoke: async (executable, argv) => {
    if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now(), finished_at: now() };
    args = argv;
    copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace/rrhh-web")));
    // Lo que haría Vite 4 dentro del contenedor.
    await writeFile(join(copy, "vite.config.js.timestamp-1727-b.mjs"), "export default {};\n");
    assert.equal(await readFile(join(copy, "src", "app.js"), "utf8"), "export const app = 1;\n");
    await assert.rejects(readFile(join(copy, "node_modules", "vite", "index.js")), /ENOENT/, "node_modules no se copia");
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now(), finished_at: now() };
  } });
  const npm = { requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" };
  const result = await runner.run(npm, root);
  const mounts = mountsIn(args);
  assert.ok(mounts.includes(`type=bind,src=${root},dst=/workspace,readonly`));
  assert.ok(mounts.includes(`type=bind,src=${join(root, "rrhh-web", "node_modules")},dst=/workspace/rrhh-web/node_modules,readonly`));
  assert.ok(args.includes(`/workspace/rrhh-web/node_modules/.vite-temp:rw,nosuid,size=${config.execution.runners.docker.tmpfs_mb}m,mode=1777`));
  assert.equal(result.enforcement.capabilities.confines_workspace, true);
  assert.deepEqual(result.enforcement.ephemeral_paths, ["/workspace/rrhh-web"]);
  await assert.rejects(readFile(join(root, "rrhh-web", "vite.config.js.timestamp-1727-b.mjs")), /ENOENT/, "el host no cambia");
  await assert.rejects(readdir(copy), /ENOENT/, "la copia se borra");
});

test("la copia efímera se borra aunque la ejecución falle, y . copia el proyecto entero", async (t) => {
  const root = await proyectoVite(t);
  const whole = structuredClone(config);
  whole.execution.runners.docker.extra_mounts = [{ host_path: ".", read_only: false, mode: "ephemeral" }, { host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  let copy = null; let args = null;
  const runner = createDockerQualityRunner(whole, { invoke: async (executable, argv) => {
    const now = new Date().toISOString();
    if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now };
    args = argv;
    copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace")));
    throw new Error("docker se cayó");
  } });
  await assert.rejects(runner.run({ ...operation, cwd: "." }, root), /docker se cayó/);
  await assert.rejects(readdir(copy), /ENOENT/);
  const mounts = mountsIn(args);
  // La copia sustituye al bind de sólo lectura; .git y node_modules llegan del original en sólo lectura.
  assert.ok(mounts.includes(`type=bind,src=${copy},dst=/workspace`));
  assert.ok(mounts.includes(`type=bind,src=${join(root, ".git")},dst=/workspace/.git,readonly`));
  assert.ok(mounts.includes(`type=bind,src=${join(root, "rrhh-web", "node_modules")},dst=/workspace/rrhh-web/node_modules,readonly`));
  assert.equal(mounts.some((mount) => mount.endsWith("dst=/workspace/rrhh-web")), false, "el proyecto entero ya lo contiene");
  assert.equal(dockerInvocationCapabilities({ args, image: config.execution.runners.docker.image }).confines_workspace, true);
});

// #47: `cp` conserva dueño y modo del host, y el contenedor corre como otro uid
// (65534): sin escritura para *other*, Vite fallaba con EACCES en la copia.
test("la copia efímera es escribible por el usuario no-root del runner sin tocar el host (#47)", { skip: process.platform === "win32" && "modos POSIX" }, async (t) => {
  const root = await proyectoVite(t);
  const secreto = join(root, "secreto.txt");
  await writeFile(secreto, "host\n");
  await chmod(secreto, 0o600);
  await chmod(join(root, "rrhh-web", "vite.config.js"), 0o644);
  await chmod(join(root, "rrhh-web", "src"), 0o755);
  await writeFile(join(root, "rrhh-web", "run.sh"), "#!/bin/sh\n");
  await chmod(join(root, "rrhh-web", "run.sh"), 0o744);
  await symlink(secreto, join(root, "rrhh-web", "enlace"));
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  const modes = {};
  const runner = createDockerQualityRunner(ephemeral, { invoke: async (executable, argv) => {
    const now = new Date().toISOString();
    if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now };
    const copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace/rrhh-web")));
    const mode = async (path) => (await lstat(path)).mode & 0o777;
    Object.assign(modes, { parent: await mode(dirname(copy)), copy: await mode(copy), src: await mode(join(copy, "src")),
      config: await mode(join(copy, "vite.config.js")), script: await mode(join(copy, "run.sh")),
      node_modules: await mode(join(copy, "node_modules")), link: (await lstat(join(copy, "enlace"))).isSymbolicLink() });
    return { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now };
  } });
  await runner.run({ requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" }, root);
  assert.deepEqual(modes, { parent: 0o700, copy: 0o777, src: 0o777, config: 0o666, script: 0o777, node_modules: 0o777, link: true });
  // El enlace se copió tal cual y no se siguió: el fichero del host conserva su modo.
  assert.equal((await stat(secreto)).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, "rrhh-web", "vite.config.js"))).mode & 0o777, 0o644);
  assert.equal((await stat(join(root, "rrhh-web", "src"))).mode & 0o777, 0o755);
});

// #53: lo que el contenedor crea en la copia sale con su uid y modo 755, y el
// host, que no es ese uid ni root, no puede borrarlo: EACCES en el unlink.
const eacces = (path) => Object.assign(new Error(`EACCES: permission denied, unlink '${path}/dist/assets/index.js'`), { code: "EACCES" });

test("si el host no puede borrar la copia, un contenedor con el uid del runner le devuelve los permisos (#53)", async (t) => {
  const root = await proyectoVite(t);
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  const calls = []; let copy = null; let removals = 0;
  const runner = createDockerQualityRunner(ephemeral, {
    invoke: async (executable, argv) => {
      const now = new Date().toISOString();
      if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now };
      calls.push(argv);
      if (calls.length === 1) copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace/rrhh-web")));
      return { exit_code: 0, stdout: "build ok", stderr: "", started_at: now, finished_at: now };
    },
    remove: async (path, options) => {
      removals += 1;
      if (removals === 1) throw eacces(path);
      return rm(path, options);
    },
  });
  const npm = { requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "run", "build"], cwd: ".", network_policy: "deny" };
  const result = await runner.run(npm, root);
  assert.equal(result.stdout, "build ok", "la ronda conserva el resultado del contenedor");
  assert.equal(calls.length, 2);
  const reclaim = calls[1];
  const image = ephemeral.execution.runners.docker.image;
  assert.deepEqual(reclaim.slice(0, reclaim.indexOf(image)), ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--user", "65534:65534", "--entrypoint", "sh",
    "--mount", `type=bind,src=${copy},dst=/nilo-ephemeral`]);
  assert.deepEqual(reclaim.slice(reclaim.indexOf(image) + 1), ["-c", "find /nilo-ephemeral -mindepth 1 ! -type l -exec chmod a+rwX {} + 2>/dev/null; exit 0"]);
  assert.equal(removals, 2);
  await assert.rejects(readdir(dirname(copy)), /ENOENT/, "la copia se borra");
});

test("sin fallo del host no hay contenedor de reclamo (#53)", async (t) => {
  const root = await proyectoVite(t);
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  let runs = 0;
  const runner = createDockerQualityRunner(ephemeral, { invoke: async (executable, argv) => {
    const now = new Date().toISOString();
    if (argv[0] !== "image") runs += 1;
    return { exit_code: 0, stdout: argv[0] === "image" ? `sha256:${digest}\n` : "ok", stderr: "", started_at: now, finished_at: now };
  } });
  await runner.run({ requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" }, root);
  assert.equal(runs, 1);
});

test("una limpieza que no termina no descarta la ronda: el recibo nombra lo que quedó y cómo quitarlo (#53)", async (t) => {
  const root = await proyectoVite(t);
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  let copy = null;
  t.after(() => copy && rm(dirname(copy), { recursive: true, force: true }));
  const runner = createDockerQualityRunner(ephemeral, {
    invoke: async (executable, argv) => {
      const now = new Date().toISOString();
      if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now };
      // Una imagen sin sh: el reclamo no puede devolver los permisos.
      if (argv.some((arg) => arg.endsWith(",dst=/nilo-ephemeral"))) return { exit_code: 127, stdout: "", stderr: "sh: not found", started_at: now, finished_at: now };
      copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace/rrhh-web")));
      return { exit_code: 3, stdout: "1 failed", stderr: "", started_at: now, finished_at: now };
    },
    remove: async (path) => { throw eacces(path); },
  });
  const result = await runner.run({ requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" }, root);
  assert.deepEqual([result.exit_code, result.stdout], [3, "1 failed"], "la ronda conserva el resultado del contenedor");
  const cleanup = result.enforcement.ephemeral_cleanup;
  assert.equal(cleanup.status, "LEFT_BEHIND");
  assert.equal(cleanup.path, dirname(copy));
  assert.match(cleanup.error, /EACCES/);
  assert.ok(cleanup.remedy.includes(`src=${copy},dst=/nilo-ephemeral`), cleanup.remedy);
  assert.ok([`rm -rf ${dirname(copy)}`, `rm -rf '${dirname(copy)}'`].some((command) => cleanup.remedy.endsWith(command)), cleanup.remedy);
});

test("si la ejecución falla y la limpieza también, manda el error de la ejecución (#53)", async (t) => {
  const root = await proyectoVite(t);
  const ephemeral = structuredClone(config);
  ephemeral.execution.runners.docker.extra_mounts = [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }];
  let copy = null;
  t.after(() => copy && rm(dirname(copy), { recursive: true, force: true }));
  const runner = createDockerQualityRunner(ephemeral, {
    invoke: async (executable, argv) => {
      const now = new Date().toISOString();
      if (argv[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now };
      if (argv.some((arg) => arg.endsWith(",dst=/nilo-ephemeral"))) return { exit_code: 0, stdout: "", stderr: "", started_at: now, finished_at: now };
      copy = srcOf(mountsIn(argv).find((mount) => mount.endsWith("dst=/workspace/rrhh-web")));
      throw new Error("docker se cayó");
    },
    remove: async (path) => { throw eacces(path); },
  });
  await assert.rejects(runner.run({ requested_executable: "npm", executable: "npm", args: ["--prefix", "rrhh-web", "test"], cwd: ".", network_policy: "deny" }, root), /docker se cayó/);
});

test("configurar acepta RUTA:ephemeral dentro del proyecto y la rechaza fuera", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-ephemeral-configure-"));
  const sibling = await mkdtemp(join(tmpdir(), "nilo-docker-ephemeral-sibling-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(sibling, { recursive: true, force: true })]));
  await installWithDocker(root, "Docker ephemeral");
  await mkdir(join(root, "rrhh-web"));
  const configured = await configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: "rrhh-web", read_only: false, mode: "ephemeral" }, { host_path: ".", read_only: false, mode: "ephemeral" }],
    invoke: dockerInspect() });
  assert.deepEqual(configured.runner.extra_mounts, [
    { host_path: "rrhh-web", read_only: false, mode: "ephemeral" }, { host_path: ".", read_only: false, mode: "ephemeral" }]);
  assert.equal(configured.verification.capabilities.confines_workspace, true);
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: `harness-test@sha256:${digest}`,
    extraMounts: [{ host_path: relative(root, sibling).replaceAll("\\", "/"), read_only: false, mode: "ephemeral" }], invoke: dockerInspect() }),
  /DOCKER-EPHEMERAL-OUTSIDE-PROJECT/);
});

test("el diagnóstico del runner reconoce las salidas literales de #44, #45 y #42", () => {
  const image = `node@sha256:${digest}`;
  const run = (argv, stderr, exit_code = 1) => runnerDiagnostics({ argv, exit_code, stdout: "", stderr, enforcement: { runner: "docker", image } });
  // #44: el entrypoint de node:* interpretó bun como un módulo.
  const bun = run(["bun", "run", "test"], "node:internal/modules/cjs/loader:1228\n  throw err;\nError: Cannot find module '/workspace/bun'");
  assert.equal(bun[0].code, "RUNNER-EXECUTABLE-MISSING");
  assert.equal(bun[0].executable, "bun");
  assert.match(bun[0].command, /--image IMAGEN_CON_BUN --apply$/);
  // #45: Vite 5.1+ escribe bajo node_modules/.vite-temp.
  const vite5 = run(["bun", "run", "test"], "Error: EROFS: read-only file system, open '/workspace/node_modules/.vite-temp/vite.config.ts.timestamp-1-a.mjs'");
  assert.deepEqual([vite5[0].remedy, vite5[0].path], ["scratch", "node_modules/.vite-temp"]);
  // #42: Vite 4 escribe junto a la config, dentro del paquete.
  const vite4 = run(["npm", "--prefix", "rrhh-web", "test"], "Error: EROFS: read-only file system, open '/workspace/rrhh-web/vite.config.js.timestamp-1727-b.mjs'");
  assert.deepEqual([vite4[0].remedy, vite4[0].path], ["ephemeral", "rrhh-web"]);
  assert.equal(vite4[0].command, `nilo quality:runner:configure --image ${image} --extra-mount rrhh-web:ephemeral --apply`);
  // Fuera de /workspace ningún mount lo arregla: se dice qué hacer con la herramienta.
  assert.equal(run(["npm", "test"], "EROFS: read-only file system, mkdir '/.cache/tool'")[0].remedy, "tool-temp-dir");
  // Sin Docker, con exit 0 o sin firma literal, no hay diagnóstico.
  assert.deepEqual(runnerDiagnostics({ argv: ["bun"], exit_code: 127, stderr: "executable file not found", enforcement: null }), []);
  assert.deepEqual(run(["npm", "test"], "EROFS: read-only file system, open '/workspace/x'", 0), []);
  assert.deepEqual(run(["npm", "test"], "AssertionError: expected read-only file system"), []);
});

test("un subproceso que el runner aislado no trae es infraestructura; Docker real va a la firma sin runner (#50)", () => {
  const image = `node@sha256:${digest}`;
  const run = (stderr, exit_code = 1, stdout = "") => runnerDiagnostics({ argv: ["node", "apps/shell/service/e2e/run-e2e.mjs"], exit_code, stdout, stderr,
    enforcement: { runner: "docker", image, cwd: "/workspace" } });
  // El caso del issue: el e2e orquesta docker compose y el runner no tiene ni binario ni socket.
  const docker = run("node:events:497\n      throw er; // Unhandled 'error' event\nError: spawn docker ENOENT\n    at ChildProcess._handle.onexit");
  assert.equal(docker.length, 1);
  assert.deepEqual([docker[0].code, docker[0].executable, docker[0].remedy, docker[0].command],
    ["RUNNER-SUBPROCESS-MISSING", "docker", "host-lane", null]);
  assert.match(docker[0].detail, /socket/);
  // También por ruta absoluta del sistema, con spawnSync y desde stdout; la misma no se repite.
  const podman = run("", 1, "Error: spawnSync /usr/bin/podman ENOENT\nError: spawnSync /usr/bin/podman ENOENT");
  assert.deepEqual(podman.map((entry) => [entry.executable, entry.remedy]), [["podman", "host-lane"]]);
  // Cualquier otro executable del sistema se arregla con una imagen que lo traiga.
  const git = run("Error: spawn git ENOENT");
  assert.deepEqual([git[0].code, git[0].remedy], ["RUNNER-SUBPROCESS-MISSING", "image"]);
  assert.match(git[0].command, /--image IMAGEN_CON_GIT --apply$/);
  // Un script del candidato que no existe sigue siendo del candidato.
  assert.deepEqual(run("Error: spawn ./scripts/x.sh ENOENT"), []);
  assert.deepEqual(run("Error: spawn /workspace/bin/x ENOENT"), []);
  // Con exit 0 o fuera de Docker no hay diagnóstico.
  assert.deepEqual(run("Error: spawn docker ENOENT", 0), []);
  assert.deepEqual(runnerDiagnostics({ argv: ["node"], exit_code: 1, stderr: "Error: spawn docker ENOENT", enforcement: null }), []);
});

test("el diagnóstico del runner reconoce EACCES como infraestructura (#49)", () => {
  const image = `node@sha256:${digest}`;
  const run = (stderr, enforcement = {}, exit_code = 1) => runnerDiagnostics({ argv: ["npm", "test"], exit_code, stdout: "", stderr,
    enforcement: { runner: "docker", image, user: "65534:65534", cwd: "/workspace", ...enforcement } });
  // El caso del issue: los tests pasan y Vitest muere al guardar su caché en un scratch ya montado.
  const mounted = run("Error: EACCES: permission denied, mkdir '/workspace/rrhh-web/node_modules/.vite/vitest'",
    { cwd: "/workspace/rrhh-web", scratch_paths: ["/workspace/rrhh-web/node_modules/.vite"] });
  assert.equal(mounted.length, 1);
  assert.deepEqual([mounted[0].code, mounted[0].written_path, mounted[0].remedy, mounted[0].command],
    ["RUNNER-PERMISSION-DENIED", "/workspace/rrhh-web/node_modules/.vite/vitest", "runner-permissions", null]);
  // Lo mismo dentro de una copia efímera ya montada.
  assert.equal(run("EACCES: permission denied, open '/workspace/rrhh-web/vite.config.js.timestamp-1-a.mjs'",
    { ephemeral_paths: ["/workspace/rrhh-web"] })[0].remedy, "runner-permissions");
  // Sin montar, el remedio es el de EROFS.
  const unmounted = run("Error: EACCES: permission denied, mkdir '/workspace/node_modules/.vite/vitest'");
  assert.deepEqual([unmounted[0].code, unmounted[0].remedy, unmounted[0].path], ["RUNNER-PERMISSION-DENIED", "scratch", "node_modules/.vite"]);
  // Una ruta relativa es relativa al cwd del contenedor, no algo fuera de /workspace.
  const relativePath = run("Error: EACCES: permission denied, mkdir 'node_modules/.vite/vitest'", { cwd: "/workspace/rrhh-web" });
  assert.deepEqual([relativePath[0].written_path, relativePath[0].path], ["/workspace/rrhh-web/node_modules/.vite/vitest", "rrhh-web/node_modules/.vite"]);
  // EROFS conserva su código y la misma ruta no se diagnostica dos veces.
  assert.deepEqual(run("EROFS: read-only file system, open '/workspace/x/a'\nEROFS: read-only file system, open '/workspace/x/a'").map((entry) => entry.code),
    ["RUNNER-READ-ONLY-PATH"]);
  // Sin firma literal, con exit 0 o fuera de Docker no hay diagnóstico.
  assert.deepEqual(run("AssertionError: expected permission denied"), []);
  assert.deepEqual(run("EACCES: permission denied, mkdir '/workspace/x'", {}, 0), []);
  assert.deepEqual(runnerDiagnostics({ argv: ["npm"], exit_code: 1, stderr: "EACCES: permission denied, mkdir '/workspace/x'", enforcement: null }), []);
});

test("configurar avisa si la imagen no trae el executable que declaran las units activas (#44)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-executables-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker executables");
  const unit = { id: "RE-ORG-MENSAJE-DILUCION-001", title: "Mensaje de dilucion",
    objective: { outcome: "La participacion muestra el mensaje de dilucion", non_goals: ["Tocar el backend"] },
    scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 3 },
    contract: { inputs: ["La participacion"], outputs: ["El mensaje"], invariants: ["No cambia la API"], edge_cases: ["Participacion cero"] },
    implementation_guidance: { required: ["Usar el componente existente"], forbidden: ["Dependencias nuevas"], references: ["src/app.tsx"] },
    acceptance: { checks: ["El mensaje aparece con la dilucion"], test_command: "bun run test" } };
  await addAuthorizedWorkItem({ project: root, id: unit.id, goal: "Mostrar el mensaje de dilucion de la participacion", kind: "code", codeUnit: unit,
    risk: "low", readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], assignedRole: "developer" });
  const probes = [];
  const invoke = (answer) => async (executable, args) => {
    const now = new Date().toISOString();
    if (args[0] === "image") return { exit_code: 0, stdout: `sha256:${digest}|\n`, stderr: "", started_at: now, finished_at: now };
    probes.push(args);
    return { exit_code: answer, stdout: answer === 0 ? "/usr/local/bin/bun\n" : "", stderr: "", started_at: now, finished_at: now };
  };
  const missing = await configureDockerQualityRunner({ project: root, image: `node@sha256:${digest}`, invoke: invoke(1) });
  assert.deepEqual(missing.verification.executables, [{ executable: "bun", image: `node@sha256:${digest}`, units: [unit.id], resolved: false }]);
  assert.match(missing.warnings[0], /^DOCKER-IMAGE-EXECUTABLE-MISSING: la imagen node@sha256:a+ no trae bun, que declaran RE-ORG-MENSAJE-DILUCION-001/);
  // Se pregunta aislado y con el nombre como argumento, nunca dentro del script.
  const probe = probes[0];
  assert.deepEqual(probe.slice(probe.indexOf("--entrypoint"), probe.indexOf("--entrypoint") + 2), ["--entrypoint", "sh"]);
  assert.deepEqual(probe.slice(-4), ["-c", "command -v \"$1\"", "sh", "bun"]);
  assert.equal(probe[probe.indexOf("--network") + 1], "none");
  const present = await configureDockerQualityRunner({ project: root, image: `oven/bun@sha256:${digest}`, invoke: invoke(0) });
  assert.equal(present.verification.executables[0].resolved, true);
  assert.equal(present.warnings, undefined);
  const noShell = await configureDockerQualityRunner({ project: root, image: `distroless@sha256:${digest}`, invoke: invoke(127) });
  assert.equal(noShell.verification.executables[0].resolved, null);
  assert.match(noShell.warnings[0], /^DOCKER-IMAGE-EXECUTABLE-UNVERIFIED: .*sin sh/);
});

// Un monorepo con rrhh-web (Node) y rrhh-service (Python) sólo podía aislar uno
// de los dos: la unit Python salía con exit 127 en la imagen node (#54).
test("configurar --path registra la imagen de un ámbito y conserva la del proyecto (#54)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-scoped-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker scoped");
  const python = "b".repeat(64);
  const invoke = (id) => async (executable, args) => {
    const now = new Date().toISOString();
    return { exit_code: args[0] === "image" ? 0 : 1, stdout: args[0] === "image" ? `sha256:${id}|\n` : "", stderr: "", started_at: now, finished_at: now };
  };
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: "python:3.12-slim", paths: ["rrhh-service"], invoke: invoke(python) }),
    /^Error: DOCKER-RUNNER-DEFAULT-IMAGE-REQUIRED: /);
  await configureDockerQualityRunner({ project: root, image: "node:20-slim", apply: true, invoke: invoke(digest) });
  const scoped = await configureDockerQualityRunner({ project: root, image: "python:3.12-slim", paths: ["rrhh-service/"], apply: true, invoke: invoke(python) });
  assert.deepEqual(scoped.runner.scoped_images, [{ path: "rrhh-service", image: `sha256:${python}` }]);
  const docker = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8")).execution.runners.docker;
  assert.equal(docker.image, `sha256:${digest}`);
  assert.deepEqual(docker.scoped_images, [{ path: "rrhh-service", image: `sha256:${python}` }]);
  // Volver a registrar la imagen del proyecto no borra los ámbitos.
  await configureDockerQualityRunner({ project: root, image: "node:22-slim", apply: true, invoke: invoke(digest) });
  assert.deepEqual(JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8")).execution.runners.docker.scoped_images,
    [{ path: "rrhh-service", image: `sha256:${python}` }]);
  await assert.rejects(() => configureDockerQualityRunner({ project: root, image: "python:3.12-slim", paths: ["../rrhh-service"], invoke: invoke(python) }),
    /DOCKER-SCOPED-IMAGE-PATH-INVALID/);
  const broken = structuredClone(config);
  broken.execution.runners.docker.scoped_images = [{ path: "rrhh-service", image: "python:3.12-slim" }];
  assert.throws(() => createDockerQualityRunner(broken), /DOCKER-IMAGE-MUST-BE-PINNED-BY-DIGEST: rrhh-service/);
});

test("cada unit corre en la imagen del ámbito que contiene todo su write_set (#54)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-scoped-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker scoped run");
  const path = join(root, ".Nilo", "config.json");
  const enabled = JSON.parse(await readFile(path, "utf8"));
  const node = `node@sha256:${digest}`; const python = `python@sha256:${"b".repeat(64)}`; const tools = `tools@sha256:${"c".repeat(64)}`;
  enabled.execution.runners.docker = { ...enabled.execution.runners.docker, image: node,
    scoped_images: [{ path: "rrhh-service", image: python }, { path: "rrhh-service/tools", image: tools }] };
  await writeFile(path, `${JSON.stringify(enabled, null, 2)}\n`);
  const units = { "U-PY": ["rrhh-service/app/router.py", "rrhh-service/tests/**"], "U-MIXED": ["rrhh-web/src/app.ts", "rrhh-service/app/router.py"],
    "U-TOOLS": ["rrhh-service/tools/gen.py"], "U-NONE": [] };
  for (const [id, writeSet] of Object.entries(units)) {
    await addAuthorizedWorkItem({ project: root, id, goal: `Unit ${id} del monorepo`, risk: "low", acceptance: ["pasa"], tests: ["node --test"], writeSet });
  }
  const images = {};
  for (const id of Object.keys(units)) {
    const calls = [];
    const runner = await configuredQualityRunner(root, undefined, { workItemId: id, invoke: async (executable, args) => {
      calls.push(args);
      const now = new Date().toISOString();
      return { exit_code: 0, stdout: args[0] === "image" ? `sha256:${digest}\n` : "ok", stderr: "", started_at: now, finished_at: now };
    } });
    const result = await runner.run({ ...operation, cwd: "." }, root);
    const run = calls.find((args) => args[0] === "run");
    assert.equal(calls[0].at(-1), result.enforcement.image);
    assert.equal(run[run.indexOf("--entrypoint") + 2], result.enforcement.image);
    images[id] = [result.enforcement.image, result.enforcement.image_scope];
  }
  assert.deepEqual(images, { "U-PY": [python, "rrhh-service"], "U-MIXED": [node, null], "U-TOOLS": [tools, "rrhh-service/tools"], "U-NONE": [node, null] });
  // Sin unit, la del proyecto: doctor y next no hablan de ninguna.
  assert.equal((await configuredQualityRunner(root)).name, "docker");
});

test("la imagen ausente de un ámbito nombra su salida y repair --path la recupera (#54)", async (t) => {
  const python = `python@sha256:${"b".repeat(64)}`;
  const scoped = structuredClone(config);
  scoped.execution.runners.docker.scoped_images = [{ path: "rrhh-service", image: python }];
  const missing = async () => ({ exit_code: 1, stdout: "", stderr: "Error: No such image" });
  const error = await createDockerQualityRunner(runnerConfigForUnit(scoped, ["rrhh-service/app/router.py"]), { invoke: missing })
    .run(operation, "C:/workspace/project").catch((caught) => caught);
  assert.match(error.message, /^DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE: la imagen python@sha256:b+ del runner para rrhh-service /);
  assert.equal(describeCliError(error, ["code:run:audit"]).fix, "nilo tools:ensure runner --apply");

  const root = await mkdtemp(join(tmpdir(), "nilo-docker-scoped-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker scoped repair");
  const path = join(root, ".Nilo", "config.json");
  const enabled = JSON.parse(await readFile(path, "utf8"));
  enabled.execution.runners.docker = { ...enabled.execution.runners.docker, image: `node@sha256:${digest}`,
    scoped_images: [{ path: "rrhh-service", image: python }] };
  await writeFile(path, `${JSON.stringify(enabled, null, 2)}\n`);
  const before = await readFile(path, "utf8");
  const calls = [];
  let present = false;
  const invoke = async (executable, args) => {
    calls.push(args);
    const now = new Date().toISOString();
    if (args[0] === "pull") { present = true; return { exit_code: 0, stdout: "", stderr: "", started_at: now, finished_at: now }; }
    return present ? { exit_code: 0, stdout: `sha256:${"b".repeat(64)}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 1, stdout: "", stderr: "Error: No such image", started_at: now, finished_at: now };
  };
  const restored = await repairDockerQualityRunner({ project: root, paths: ["rrhh-service"], apply: true, invoke });
  assert.equal(restored.status, "restored");
  assert.equal(restored.image, python);
  assert.deepEqual(calls.find((args) => args[0] === "pull"), ["pull", python]);
  assert.equal(await readFile(path, "utf8"), before);
  await assert.rejects(() => repairDockerQualityRunner({ project: root, paths: ["rrhh-web"], invoke }),
    /^Error: DOCKER-IMAGE-SCOPE-UNKNOWN: no hay imagen registrada para rrhh-web; las registradas son rrhh-service\./);
});

test("configurar pregunta cada executable a la imagen que usará su unit (#54)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-docker-scoped-exec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await installWithDocker(root, "Docker scoped executables");
  const unit = { id: "MCR-F07-S01-B01-U19", title: "Calculo de comisiones",
    objective: { outcome: "El router calcula las comisiones", non_goals: ["Tocar el frontend"] },
    scope: { read_paths: ["rrhh-service/**"], write_paths: ["rrhh-service/app/commissions/router.py", "rrhh-service/tests/test_commission_calculos.py"],
      forbidden_paths: [], max_files_changed: 2 },
    contract: { inputs: ["Las ventas"], outputs: ["La comision"], invariants: ["No cambia la API"], edge_cases: ["Ventas cero"] },
    implementation_guidance: { required: ["Usar el router existente"], forbidden: ["Dependencias nuevas"], references: ["rrhh-service/app"] },
    acceptance: { checks: ["La comision se calcula"], test_command: "python3 -m unittest discover -s rrhh-service/tests" } };
  await addAuthorizedWorkItem({ project: root, id: unit.id, goal: "Calcular las comisiones del backend Python", kind: "code", codeUnit: unit,
    risk: "low", readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], assignedRole: "developer" });
  const python = "b".repeat(64);
  const probes = [];
  const invoke = (id) => async (executable, args) => {
    const now = new Date().toISOString();
    if (args[0] === "image") return { exit_code: 0, stdout: `sha256:${id}|\n`, stderr: "", started_at: now, finished_at: now };
    const image = args[args.indexOf("--entrypoint") + 2];
    probes.push(image);
    return { exit_code: image === `sha256:${python}` ? 0 : 1, stdout: "", stderr: "", started_at: now, finished_at: now };
  };
  const node = await configureDockerQualityRunner({ project: root, image: "node:20-slim", apply: true, invoke: invoke(digest) });
  assert.match(node.warnings[0], /^DOCKER-IMAGE-EXECUTABLE-MISSING: la imagen sha256:a+ no trae python3, que declaran MCR-F07-S01-B01-U19; .*--path RUTA/);
  const scoped = await configureDockerQualityRunner({ project: root, image: "python:3.12-slim", paths: ["rrhh-service"], apply: true, invoke: invoke(python) });
  assert.deepEqual(scoped.verification.executables, [{ executable: "python3", image: `sha256:${python}`, units: [unit.id], resolved: true }]);
  assert.equal(scoped.warnings, undefined);
  assert.deepEqual(probes, [`sha256:${digest}`, `sha256:${python}`]);
});

test("el diagnóstico del runner conserva el ámbito y ofrece --path ante un executable ausente (#54)", () => {
  const python = `python@sha256:${"b".repeat(64)}`;
  const missing = "exec: \"python3\": executable file not found in $PATH";
  const scoped = runnerDiagnostics({ argv: ["python3", "-m", "unittest"], exit_code: 127, stdout: "", stderr: missing,
    enforcement: { runner: "docker", image: python, image_scope: "rrhh-service" } });
  assert.equal(scoped[0].command, "nilo quality:runner:configure --image IMAGEN_CON_PYTHON3 --path rrhh-service --apply");
  const cache = runnerDiagnostics({ argv: ["python3"], exit_code: 1, stdout: "", stderr: "OSError: EROFS: read-only file system, open '/workspace/rrhh-service/.pytest_cache/v'",
    enforcement: { runner: "docker", image: python, image_scope: "rrhh-service" } });
  assert.equal(cache[0].command, `nilo quality:runner:configure --image ${python} --path rrhh-service --extra-mount rrhh-service/.pytest_cache:ephemeral --apply`);

  const node = `node@sha256:${digest}`;
  const writeSet = ["rrhh-service/app/commissions/router.py", "rrhh-service/tests/test_commission_calculos.py"];
  const unscoped = runnerDiagnostics({ argv: ["python3"], exit_code: 127, stdout: "", stderr: missing, enforcement: { runner: "docker", image: node } }, { writeSet });
  assert.equal(unscoped[0].command, "nilo quality:runner:configure --image IMAGEN_CON_PYTHON3 --apply");
  assert.match(unscoped[0].detail, /si sólo rrhh-service\/ usa esa toolchain, .*nilo quality:runner:configure --image IMAGEN_CON_PYTHON3 --path rrhh-service --apply$/);
  for (const other of [undefined, ["rrhh-web/src/app.ts", ...writeSet], ["setup.py"], ["**/*.py"]]) {
    const plain = runnerDiagnostics({ argv: ["python3"], exit_code: 127, stdout: "", stderr: missing, enforcement: { runner: "docker", image: node } }, { writeSet: other });
    assert.doesNotMatch(plain[0].detail, /--path/);
  }
});
