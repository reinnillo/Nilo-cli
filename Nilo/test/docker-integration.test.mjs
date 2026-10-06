import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EPHEMERAL_PREFIX, createDockerQualityRunner, externalMountDestination } from "#execution/execution";

/**
 * El runner aislado con Docker real y un `runner.user` no-root (5.18.0, K2).
 *
 * Las demás pruebas del runner comprueban los argumentos de `docker`, no una
 * escritura real, y por eso cada clase de ruta falló en producción por
 * separado: el workspace de sólo lectura (#42, #45), la copia efímera que el
 * uid del contenedor no podía escribir (#47), el tmpfs que heredaba el 0755 del
 * punto de montaje (#48), el EACCES del usuario no-root (#49) y la copia que el
 * host no podía borrar (#53). Aquí un único comando escribe en cada clase
 * escribible y comprueba que el workspace sigue sin poder escribirse.
 *
 * Los permisos sólo discriminan en un host Linux. Docker Desktop presenta los
 * binds de Windows y macOS como 0777, y ahí #47, #48 y #53 pasan aunque vuelvan.
 * Desde Windows se corre en Linux con un contenedor que hace de host. Ese
 * contenedor lleva `docker-cli` y `git`, el socket de Docker, un TMPDIR que
 * existe con la misma ruta en la VM y un usuario no-root:
 *
 *   docker run --rm --user 1000:1000 --group-add 0 -v /var/run/docker.sock:/var/run/docker.sock \
 *     -v /tmp/nilo-k2:/tmp/nilo-k2 -e TMPDIR=/tmp/nilo-k2 -v "$PWD":/repo:ro -w /repo IMAGEN \
 *     node --test test/docker-integration.test.mjs
 *
 * Sin Docker se salta con el motivo en la salida. La imagen es
 * `NILO_DOCKER_TEST_IMAGE` si se define, una `busybox` o `alpine` local, o
 * `busybox` descargada; sin ninguna, también se salta y lo dice.
 */

const docker = (args, options = {}) => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000, windowsHide: true, ...options });

function localImage() {
  const requested = process.env.NILO_DOCKER_TEST_IMAGE;
  for (const reference of [requested, "busybox:latest", "busybox", "alpine:latest", "alpine"].filter(Boolean)) {
    const inspected = docker(["image", "inspect", "--format", "{{.Id}}", reference]);
    if (inspected.status === 0 && /^sha256:[a-f0-9]{64}$/.test(inspected.stdout.trim())) return inspected.stdout.trim();
  }
  if (requested) return null;
  if (docker(["pull", "busybox:latest"], { timeout: 300_000 }).status !== 0) return null;
  const pulled = docker(["image", "inspect", "--format", "{{.Id}}", "busybox:latest"]);
  return pulled.status === 0 ? pulled.stdout.trim() : null;
}

/** El motivo para saltar la prueba, o null si hay Docker y una imagen con `sh`. */
function unavailable() {
  const server = docker(["version", "--format", "{{.Server.Version}}"]);
  if (server.error) return `Docker no está instalado (${server.error.code ?? server.error.message})`;
  if (server.status !== 0) return `el daemon de Docker no responde: ${(server.stderr || server.stdout).trim().split("\n")[0]}`;
  return localImage() ? null : "no hay una imagen con sh (busybox o alpine) ni se pudo descargar busybox; define NILO_DOCKER_TEST_IMAGE";
}

const WRITES = Object.freeze({
  "/tmp/sonda": "tmpfs /tmp",
  "/workspace/node_modules/.vite/sonda": "tmpfs automático de node_modules/.vite, con el punto de montaje creado en el host (#45, #48)",
  "/workspace/.cache-declarada/sonda": "scratch declarado en scratch_paths",
  "/workspace/web/vite.config.js.timestamp-sonda": "copia efímera junto a la config (#42, #47)",
  "/workspace/web/creado/sonda": "directorio que crea el contenedor en la copia efímera (#53)",
});

const script = (writes) => [
  "w() { if (echo ok > \"$1\") 2>/dev/null; then echo \"ESCRIBE $1\"; else echo \"NO-ESCRIBE $1\"; fi; }",
  "mkdir -p /workspace/web/creado 2>/dev/null",
  ...Object.keys(writes).map((path) => `w ${path}`),
  "w /workspace/sonda-solo-lectura",
  "w /workspace/web/node_modules/sonda-excluido",
  // #76: un enlace de node_modules a la ruta absoluta del hermano resuelve dentro del contenedor.
  "if [ -f /workspace/node_modules/@hermano/paquete/marca ]; then echo RESUELVE-ENLACE; else echo NO-RESUELVE-ENLACE; fi",
].join("\n");

async function ephemeralCopies() {
  return (await readdir(tmpdir())).filter((name) => name.startsWith(EPHEMERAL_PREFIX)).sort();
}

test("con Docker real y runner.user no-root, cada clase escribible se escribe, el workspace no y la copia efímera no deja restos", async (t) => {
  const reason = unavailable();
  if (reason) {
    t.skip(`sin Docker: ${reason}`);
    return;
  }
  const parent = await mkdtemp(join(tmpdir(), "nilo-docker-real-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = join(parent, "proyecto");
  const sibling = join(parent, "hermano");
  await mkdir(join(project, "web", "node_modules"), { recursive: true });
  await mkdir(join(project, "node_modules", ".vite"), { recursive: true });
  await mkdir(join(project, ".cache-declarada"), { recursive: true });
  await mkdir(sibling, { recursive: true });
  await writeFile(join(project, "web", "vite.config.js"), "export default {};\n", "utf8");
  await writeFile(join(project, ".gitignore"), "node_modules/\n.cache-declarada/\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: project });
  // Un montaje externo escribible depende de los permisos del host, que Nilo no
  // cambia: el propietario lo deja escribible para el uid del runner.
  if (process.platform !== "win32") await chmod(sibling, 0o777);
  // El montaje externo está en la ruta del host (#76): un enlace absoluto hacia él resuelve igual que fuera.
  await writeFile(join(sibling, "marca"), "ok\n", "utf8");
  await mkdir(join(project, "node_modules", "@hermano"), { recursive: true });
  if (process.platform !== "win32") await symlink(sibling, join(project, "node_modules", "@hermano", "paquete"));
  const writes = { ...WRITES, [`${externalMountDestination(sibling)}/sonda`]: "montaje externo escribible" };

  const image = localImage();
  const config = { execution: { isolation: "docker", runners: { docker: { executable: "docker", image, user: "65534:65534",
    cpus: 1, memory_mb: 256, pids: 64, tmpfs_mb: 16, scratch_paths: [".cache-declarada"],
    extra_mounts: [{ host_path: "../hermano", read_only: false }, { host_path: "web", mode: "ephemeral", read_only: false }] } } } };
  const runner = createDockerQualityRunner(config);
  assert.deepEqual({ network: runner.enforces_network, credentials: runner.isolates_credentials, workspace: runner.confines_workspace },
    { network: true, credentials: true, workspace: true });

  const before = await ephemeralCopies();
  const result = await runner.run({ requested_executable: "sh", executable: "sh", args: ["-c", script(writes)], cwd: ".", network_policy: "deny" }, project);
  const lines = new Set(result.stdout.trim().split(/\r?\n/));
  for (const [path, label] of Object.entries(writes)) {
    assert.ok(lines.has(`ESCRIBE ${path}`), `${label}: el usuario no-root no pudo escribir ${path}\n${result.stdout}\n${result.stderr}`);
  }
  if (process.platform !== "win32") assert.ok(lines.has("RESUELVE-ENLACE"), `el enlace absoluto al hermano no resuelve en el contenedor\n${result.stdout}`);
  assert.ok(lines.has("NO-ESCRIBE /workspace/sonda-solo-lectura"), `el workspace es escribible desde el contenedor\n${result.stdout}`);
  assert.ok(lines.has("NO-ESCRIBE /workspace/web/node_modules/sonda-excluido"), `lo excluido de la copia efímera es escribible\n${result.stdout}`);
  assert.equal(result.enforcement.user, "65534:65534");
  assert.equal(result.enforcement.workspace_read_only, true);
  assert.deepEqual(result.enforcement.ephemeral_paths, ["/workspace/web"]);

  assert.equal(result.enforcement.ephemeral_cleanup, undefined, JSON.stringify(result.enforcement.ephemeral_cleanup));
  assert.deepEqual(await ephemeralCopies(), before, "la copia efímera quedó en el host");
  assert.deepEqual((await readdir(join(project, "web"))).sort(), ["node_modules", "vite.config.js"], "la escritura en la copia llegó al proyecto");
});
