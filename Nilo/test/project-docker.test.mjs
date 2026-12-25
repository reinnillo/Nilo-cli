import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { updateChatProject } from "#chat/projects";
import { openWall } from "#chat/wall";
import { deployEnvironment } from "#execution/deploy";
import { dockerCertificates, dockerEnvironment, dockerFolder, exportedLines, machineDockerEnvironment, readProjectDocker } from "#execution/docker-access";
import { operationFromCommand, runProjectCommand } from "#execution/execution";
import { projectDockerOff, projectDockerOn, projectDockerStatus, useProjectDocker } from "#execution/project-docker";
import { listSuggestions } from "#work/suggestions";

/** DK1 (1.8.0): el Docker de un proyecto no alcanza a los demás ni al equipo, y ninguna orden suya acaba en el del equipo. */

async function project(t) {
  const directory = await mkdtemp(join(process.env.NILO_DOCKER_TEST_HOME ?? tmpdir(), "nilo-docker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const before = process.env.NILO_HOME;
  process.env.NILO_HOME = join(directory, "nilo home");
  t.after(() => { if (before === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = before; });
  const install = async (name) => {
    await mkdir(join(directory, name));
    await applyInstallPlan(await buildInstallPlan({ project: join(directory, name), name }));
    return resolveProject(join(directory, name));
  };
  return { directory, install, env: { ...process.env } };
}
const note = async (root, env, state = {}) => {
  await mkdir(dockerFolder(root, env), { recursive: true });
  await writeFile(join(dockerFolder(root, env), "state.json"), JSON.stringify({ schema_version: "1.0.0", root, port: 4001, address: "172.30.0.2", memory_mb: 512, cpus: 1, ...state }));
};

test("con su Docker, toda orden del proyecto va a él y la de otro proyecto no; publicar va al del equipo", async (t) => {
  const { install, env } = await project(t);
  const [one, other] = [await install("uno"), await install("otro")];
  assert.deepEqual([dockerEnvironment(one, env), await useProjectDocker(one, { env })], [{}, null]);
  await note(one, env);
  const own = dockerEnvironment(one, env);
  assert.deepEqual(own, { DOCKER_HOST: "tcp://127.0.0.1:4001", DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: dockerCertificates(one, env), NILO_DOCKER_ADDRESS: "172.30.0.2" });
  assert.deepEqual(dockerEnvironment(other, env), {});
  // Desde una sesión que ya lo lleva, el del equipo sigue siendo el del equipo; uno que eligió el propietario se respeta.
  assert.equal(machineDockerEnvironment({ ...env, ...own }).DOCKER_HOST, undefined);
  assert.equal(machineDockerEnvironment({ DOCKER_HOST: "ssh://servidor", DOCKER_CERT_PATH: "/mias" }).DOCKER_HOST, "ssh://servidor");
  assert.equal(deployEnvironment({ ...env, ...own }, one).DOCKER_CERT_PATH, undefined);
  assert.equal(exportedLines(own).find((line) => line.startsWith("export DOCKER_CERT_PATH")), `export DOCKER_CERT_PATH='${dockerCertificates(one, env)}'`, "una ruta con espacios va entre comillas");
});

test("lo que corre Nilo lo lleva aunque no arranque: falla, y no acaba en el Docker del equipo", async (t) => {
  const { install, env } = await project(t);
  const root = await install("uno");
  await writeFile(join(root, "ver.mjs"), "console.log(process.env.DOCKER_HOST);\n");
  const plain = await operationFromCommand(root, "prueba", "node ver.mjs");
  await note(root, env);
  const path = process.env.PATH;
  process.env.PATH = join(process.execPath, "..");
  t.after(() => { process.env.PATH = path; });
  const result = await runProjectCommand(root, { id: "prueba", command: "node ver.mjs", tree: root });
  assert.deepEqual([result.exit_code, result.stdout.trim()], [0, "tcp://127.0.0.1:4001"], result.stderr);
  assert.notEqual((await operationFromCommand(root, "prueba", "node ver.mjs")).environment_sha256, plain.environment_sha256);
  assert.match((await useProjectDocker(root, { env: process.env })).problem, /PROJECT-DOCKER/);
});

test("una sesión nueva lo lleva puesto en Claude y lo sabe en Codex; una desatendida no oye hablar de él", async (t) => {
  const { directory, install, env } = await project(t);
  const root = await install("uno");
  const open = async (host, id, more = {}) => (await sessionHook({ project: root, host, input: { session_id: id }, env: { ...env, ...more }, checkUpdates: async () => {} })).hookSpecificOutput?.additionalContext ?? "";
  assert.doesNotMatch(await open("claude", "s-0"), /Docker/);
  await note(root, env);
  const file = join(directory, "entorno");
  assert.match(await open("claude", "s-1", { CLAUDE_ENV_FILE: file }), /su propio Docker, y `docker` y `docker compose` ya hablan con él/);
  assert.match(await readFile(file, "utf8"), /^export DOCKER_HOST=tcp:\/\/127\.0\.0\.1:4001$/m);
  assert.match(await open("codex", "s-2"), /antes de docker, en la misma orden, export DOCKER_HOST=tcp:\/\/127\.0\.0\.1:4001; /);
});

test("sólo el propietario lo enciende o lo quita, y donde no se ha comprobado no se ofrece", async (t) => {
  const { install, env } = await project(t);
  const root = await install("uno");
  await writeFile(join(root, "compose.yml"), "services:\n  db:\n    image: postgres:16\n  api:\n    build: .\n");
  const suggested = async () => (await listSuggestions({ project: root })).suggestions.find((entry) => entry.id === "docker").status;
  assert.equal(await suggested(), process.platform === "linux" ? "due" : "not-needed");
  if (process.platform !== "linux") return assert.rejects(projectDockerOn({ project: root, env }), /PROJECT-DOCKER-PLATFORM: el Docker de cada proyecto sólo funciona por ahora en Linux/);
  await assert.rejects(projectDockerOn({ project: root, env: { ...env, NILO_UNATTENDED: "u" } }), /PROJECT-DOCKER-OWNER/);
  assert.deepEqual(await projectDockerOff({ project: root, env }), { on: false, why: "este proyecto no tiene su propio Docker" });
  await note(root, env);
  assert.equal(await suggested(), "solved");
});

const docker = (() => { try { return process.platform === "linux" && process.getuid() !== 0 && Boolean(execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: ["ignore", "pipe", "ignore"] })); } catch { return false; } })();
const real = { skip: docker ? false : "necesita Linux con Docker", timeout: 600_000 };

test("de verdad: dos proyectos no se ven, ninguno alcanza el equipo ni lo protegido, y quitarlo avisa y no deja nada", real, async (t) => {
  const { directory, install, env } = await project(t);
  const roots = [await install("uno"), await install("otro, con coma")];
  t.after(async () => { for (const root of roots) await projectDockerOff({ project: root, yes: true, env }).catch(() => {}); });
  const [one, other] = roots;
  await writeFile(join(one, ".env"), "CLAVE=secreta-de-verdad\n");
  await mkdir(join(one, ".git", "hooks"), { recursive: true });
  for (const root of roots) { const on = await projectDockerOn({ project: root, env, memory: 512, cpus: 1 }); assert.deepEqual([on.on, on.running], [true, true]); }
  const image = execFileSync("docker", ["save", process.env.NILO_DOCKER_TEST_IMAGE ?? "alpine:latest"], { maxBuffer: 1 << 30 });
  const inside = (root, ...args) => {
    const [args_, options] = Array.isArray(args[0]) ? [args[0], args[1]] : [args, {}];
    try { return execFileSync("docker", args_, { env: { ...env, ...dockerEnvironment(root, env) }, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], cwd: root, ...options }).trim(); }
    catch (error) { return `FALLA ${error.stderr}`.trim(); }
  };
  for (const root of roots) inside(root, ["load"], { input: image });
  inside(one, "run", "-d", "--name", "mio", "-p", "8080:8080", "alpine", "sh", "-c", "while true; do echo -e 'HTTP/1.0 200 OK\\r\\n\\r\\nhola' | nc -l -p 8080; done");
  assert.equal(inside(one, "ps", "--format", "{{.Names}}"), "mio");
  assert.equal(inside(other, "ps", "-a", "--format", "{{.Names}}"), "", "el otro proyecto no lo ve");
  assert.ok(!execFileSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" }).includes("mio"), "ni el equipo");
  const { address } = await projectDockerStatus({ project: one, env });
  // Desde otro programa: esta prueba no sale a la red, y la dirección del Docker no es local.
  const visit = () => { try { return execFileSync(process.execPath, ["-e", `fetch("http://${address}:8080").then((r) => r.text()).then(console.log)`], { env: { PATH: env.PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  for (const limit = Date.now() + 15_000; visit() !== "hola";) assert.ok(Date.now() < limit, "lo que abre un contenedor se ve en address");

  const shell = (script, ...flags) => inside(one, "run", "--rm", ...flags, "alpine", "sh", "-c", script);
  const code = ["-v", `${one}:/p`];
  assert.match(shell("cat /p/.env", ...code), /^# Nilo tapa este fichero/);
  assert.match(shell("umount /p/.env; cat /p/.env; echo x > /p/.git/hooks/pre-commit", ...code, "--privileged"), /FALLA|Nilo tapa/);
  assert.equal(existsSync(join(one, ".git", "hooks", "pre-commit")), false);
  shell("echo hecho > /p/nuevo", ...code);
  assert.equal((await readFile(join(one, "nuevo"), "utf8")).trim(), "hecho");
  await writeFile(join(one, "nuevo"), "mío: lo que escribe un contenedor es de quien trabaja aquí\n");
  assert.match(inside(one, "run", "--rm", "-v", `${other}:/x`, "alpine", "ls", "/x"), /FALLA/, "la carpeta de otro proyecto no se puede montar");
  assert.equal(inside(one, "run", "--rm", "-v", `${directory}:/x`, "alpine", "ls", "/x"), "uno", "la carpeta que lo contiene sólo enseña la suya");
  assert.match(inside(one, "run", "--rm", "-v", "/tmp/no-existe-aqui:/x", "alpine", "ls", "/x"), /FALLA/, "montar lo que no ve falla, no da una carpeta vacía");
  assert.doesNotMatch(inside(one, "run", "--rm", "--privileged", "-v", "/:/equipo", "alpine", "ls", "/equipo/var/run", "/equipo/home"), /docker\.sock/);

  // Comprobar su contenedor (CM1) usa este Docker, y ve el árbol que construye.
  await writeFile(join(one, "Dockerfile"), 'FROM alpine\nCMD ["sh", "-c", "while true; do echo hola | nc -l -p 9090; done"]\n');
  await writeFile(join(one, "compose.yml"), "services:\n  web:\n    build: .\n    ports: ['9090:9090']\n    volumes: ['./Dockerfile:/montado:ro']\n");
  await writeFile(join(one, ".gitignore"), "/.Nilo/\n.env*\n");
  for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "inicio"]]) execFileSync("git", args, { cwd: one, stdio: "ignore" });
  for (const file of ["Dockerfile", "compose.yml"]) { 
    // En otro programa: la dirección del Docker no es local, y esta prueba no sale a la red.
    const checked = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), "quality:container", "--project", one, "--file", file, "--port", "9090"], { env: { PATH: env.PATH, HOME: env.HOME, NILO_HOME: env.NILO_HOME }, encoding: "utf8" }));
    assert.equal(checked.checked, "arrancó y contesta en su puerto", JSON.stringify(checked));
  }
  assert.equal(inside(one, "ps", "-a", "--format", "{{.Names}}"), "mio");

  // Un fichero de claves nuevo también se tapa, y lo que estaba en marcha vuelve.
  await writeFile(join(one, ".env.local"), "OTRA=secreta\n");
  assert.equal((await useProjectDocker(one, { env, exact: true })).problem, null);
  assert.match(shell("cat /p/.env.local", ...code), /^# Nilo tapa este fichero/);
  assert.equal(inside(one, "ps", "--format", "{{.Names}}"), "mio");
  await updateChatProject(one, (entry) => { entry.secrets = true; }, env);
  await useProjectDocker(one, { env, exact: true });
  assert.equal(shell("cat /p/.env", ...code), "CLAVE=secreta-de-verdad");

  // Apagado, se enciende al usarlo, con lo que guardaba.
  execFileSync("docker", ["stop", execFileSync("docker", ["ps", "-q", "--filter", `label=nilo.project=${one}`], { encoding: "utf8" }).trim()]);
  assert.equal((await projectDockerStatus({ project: one, env })).running, false);
  assert.equal((await useProjectDocker(one, { env })).problem, null);
  assert.match(inside(one, "ps", "-a", "--format", "{{.Names}}"), /mio/);

  const warned = await projectDockerOff({ project: one, env });
  assert.deepEqual([warned.removed, warned.command, warned.loses.containers.length], [false, "nilo docker:off --yes", 1]);
  assert.ok(readProjectDocker(one, env), "sin --yes no se borra nada");
  for (const root of roots) await projectDockerOff({ project: root, yes: true, env });
  for (const kind of [["ps", "-a"], ["volume", "ls"], ["network", "ls"]]) assert.equal(execFileSync("docker", [...kind, "-q", "--filter", "name=nilo-docker-"], { encoding: "utf8" }), "");
});

const walls = (() => { try { execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-pid", "true"], { stdio: "ignore" }); return true; } catch { return false; } })();
test("de verdad: el agente encerrado en el chat usa el suyo y no alcanza el del equipo", { ...real, skip: docker && walls ? false : "necesita Linux con Docker y bubblewrap" }, async (t) => {
  const { install, env } = await project(t);
  const root = await install("uno");
  t.after(() => projectDockerOff({ project: root, yes: true, env }).catch(() => {}));
  await projectDockerOn({ project: root, env, memory: 512, cpus: 1 });
  const wall = await openWall({ root, env, docker: await useProjectDocker(root, { env, exact: true }) });
  assert.equal(wall.available, true, wall.why);
  t.after(() => wall.close());
  const { command, args } = wall.agent();
  const run = (script) => { try { return execFileSync(command, [...args, "sh", "-c", script], { env: { PATH: env.PATH, HOME: env.HOME, NILO_HOME: env.NILO_HOME, ...wall.environment }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch (error) { return `FALLA ${error.stderr}`; } };
  assert.equal(run("docker info --format '{{.Name}}'"), "docker");
  assert.match(run("env -u DOCKER_HOST -u DOCKER_TLS_VERIFY docker ps"), /FALLA/);
});
