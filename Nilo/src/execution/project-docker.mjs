import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { ownerHome, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { insideWall } from "#core/wall";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { readChatProject } from "#chat/projects";
import { secretFiles } from "#chat/secrets";
import { dockerCertificates, dockerEnvironment, dockerFolder, exportedLines, machineDockerEnvironment, readProjectDocker } from "#execution/docker-access";
import { projectGuards } from "#governance/project-guards";

/**
 * Un Docker para un solo proyecto (DK1, 1.8.0): el agente construye y prueba en él sin
 * alcanzar los contenedores de los demás ni los del equipo.
 *
 * Es el Docker oficial sin privilegios, dentro de un contenedor del Docker del equipo.
 * Del equipo sólo ve la carpeta del proyecto, con las mismas partes de sólo lectura y las
 * mismas claves tapadas que el encierro del chat: si no, montar la carpeta en un
 * contenedor sería la forma de saltárselo. Nada de esto depende de reglas sobre el texto
 * de una orden. Se apaga solo sin uso y se enciende al hacer falta; lo que guarda queda.
 *
 * Es de lo que construye el proyecto, no de cómo juzga Nilo: sin él nada se bloquea, y
 * las pruebas corren en el equipo. Sólo en Linux, que es donde está comprobado.
 */

export const DOCKER_IMAGE = "docker:29-dind-rootless";
/** Minutos sin contenedores en marcha ni nadie hablándole hasta apagarse. */
const IDLE_MINUTES = 30;
const READY_MS = 90_000;
const HOME = "/home/rootless";

/** El proceso del contenedor: el Docker y quien lo apaga sin uso. Una construcción no se ve en `docker ps`, pero tiene su conexión abierta. */
const KEEP = `dockerd-entrypoint.sh & main=$!
trap 'kill $main; wait $main; exit 0' TERM INT
( idle=0
while sleep 60; do
  if [ -z "$(docker ps -q 2>/dev/null)" ] && ! netstat -tn 2>/dev/null | grep -q ':2376 .*ESTABLISHED'; then idle=$((idle+1)); else idle=0; fi
  [ $idle -ge ${IDLE_MINUTES} ] && { kill $main; exit; }
done ) &
wait $main`;

/**
 * Un Docker sin privilegios necesita abrir los suyos, y el filtro normal no lo deja. Éste lo permite y niega lo que nada de aquí
 * usa: el canal con el equipo anfitrión de una máquina virtual (como `#chat/wall-filter`), y lo que toca el núcleo.
 */
const FILTER = { defaultAction: "SCMP_ACT_ALLOW", syscalls: [
  { names: ["socket"], action: "SCMP_ACT_ERRNO", errnoRet: 97, args: [{ index: 0, value: 40, op: "SCMP_CMP_EQ" }] },
  { names: ["io_uring_setup", "socketcall", "kexec_load", "kexec_file_load", "init_module", "finit_module", "delete_module", "perf_event_open", "userfaultfd"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
] };
const COVER = t("# Nilo tapa este fichero en el Docker del proyecto, porque guarda claves. El propietario lo permite, en la carpeta del proyecto, con: nilo chat:project --secrets\n");
const APPARMOR = "/etc/apparmor.d/rootlesskit";
const APPARMOR_PROFILE = "abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile rootlesskit /usr/bin/rootlesskit flags=(unconfined) {\n  userns,\n  include if exists <local/rootlesskit>\n}\n";

const nameOf = (root) => `nilo-docker-${sha256(root).slice(0, 16)}`;
const problem = (code, why, steps = []) => Object.assign(new Error(`${code}: ${why}${steps.length ? t`\nPara arreglarlo, en ese equipo:\n${steps.join("\n")}` : ""}`), { code });

/** Una orden al Docker del equipo. */
export const docker = (args, { env, timeout = 60_000, input, cwd } = {}) => new Promise((done) => {
  const child = execFile("docker", args, { env: machineDockerEnvironment(env), timeout, cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, missing: error?.code === "ENOENT", stdout: stdout.trim(), stderr: stderr.trim() || (error?.message ?? "") }));
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
});
async function must(args, options) {
  const result = await docker(args, options);
  if (result.code !== 0) throw problem("PROJECT-DOCKER-FAILED", t`docker ${args[0]} falló: ${result.stderr.split("\n").slice(-3).join(" ").slice(0, 400)}`);
  return result.stdout;
}

/** Lo que este equipo tiene para montarlo; falla diciendo qué falta y cómo se arregla. `root`: quien lo pide también vale como root. */
export async function machineDocker(env, { root = false } = {}) {
  if (!root && process.getuid?.() === 0) throw problem("PROJECT-DOCKER-ROOT", t("corres como root, y el Docker de un proyecto trabaja con los permisos de quien lo enciende: enciéndelo con el usuario de tus agentes"));
  const { code, missing, stdout, stderr } = await docker(["info", "--format", "{{json .}}"], { env });
  if (missing) throw problem("PROJECT-DOCKER-MISSING", t("este equipo no tiene Docker"), ["curl -fsSL https://get.docker.com | sh", "sudo usermod -aG docker $USER", t("Después, sal y vuelve a entrar en el equipo.")]);
  if (/permission denied/i.test(stderr)) throw problem("PROJECT-DOCKER-DENIED", t("tu usuario no puede usar el Docker de este equipo"), ["sudo usermod -aG docker $USER", t("Después, sal y vuelve a entrar en el equipo.")]);
  const info = code === 0 ? JSON.parse(stdout) : null;
  if (!info?.ServerVersion) throw problem("PROJECT-DOCKER-DOWN", t`el Docker de este equipo no contesta (${(info?.ServerErrors?.[0] ?? stderr).split("\n").at(-1).slice(0, 200)})`);
  const security = (info.SecurityOptions ?? []).join(" ");
  return { apparmor: security.includes("name=apparmor"), selinux: security.includes("name=selinux") };
}

const attended = (env, does) => {
  if (process.platform !== "linux") throw problem("PROJECT-DOCKER-PLATFORM", t("el Docker de cada proyecto sólo funciona por ahora en Linux, que es donde está comprobado que aísla"));
  if (insideWall()) throw problem("PROJECT-DOCKER-OWNER", t`desde el chat no se puede ${does} el Docker del proyecto: lo hace el propietario en ese equipo, en la carpeta del proyecto`);
  if (env[UNATTENDED_ENV]) throw problem("PROJECT-DOCKER-OWNER", t`una sesión desatendida no puede ${does} el Docker del proyecto: es del propietario`);
};

/** Un puerto libre de este equipo. Se guarda: lo que ya sabe la dirección sigue valiendo al volver a encenderlo. */
const freePort = () => new Promise((done, fail) => {
  const server = createServer().once("error", fail).listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
});

/** Un `--mount`: con su CSV, una coma en la ruta no parte el argumento. */
const mount = (source, target = source, readonly = false) => ["--mount", ["type=bind", `source=${source}`, `target=${target}`, ...(readonly ? ["readonly"] : [])].map((field) => (/[",]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field)).join(",")];

/** Lo que el contenedor ve del equipo. Si cambia (un fichero de claves nuevo, un permiso), hay que montarlo otra vez. */
async function projectMounts(root, env) {
  const cover = join(dockerFolder(root, env), "tapado");
  const { secrets } = await readChatProject(root, env);
  // Un enlace se tapa donde está lo que enseña; si eso está fuera del proyecto, este Docker no llega.
  const keys = secrets ? [] : [...new Set((await secretFiles(root)).map((path) => { try { return realpathSync(path); } catch { return null; } }))].filter((path) => path?.startsWith(`${root}/`));
  return [...mount(root), ...(await projectGuards(root)).flatMap(({ path, writable }) => mount(path, path, !writable)),
    ...keys.flatMap((path) => mount(cover, path, true))];
}

/** La imagen con el usuario de este equipo: el Docker trabaja con él, y lo que sus contenedores escriben en el proyecto es suyo. */
async function ownImage(env) {
  const [uid, gid] = [process.getuid(), process.getgid()];
  if ((await docker(["image", "inspect", DOCKER_IMAGE], { env })).code !== 0) await must(["pull", "-q", DOCKER_IMAGE], { env, timeout: 15 * 60_000 });
  if (uid === 1000 && gid === 1000) return DOCKER_IMAGE;
  const image = `nilo-docker:${uid}-${gid}`;
  await must(["build", "-q", "-t", image, "-"], { env, timeout: 5 * 60_000, input: `FROM ${DOCKER_IMAGE}\nUSER root\n`
    + `RUN sed -i 's/^rootless:x:1000:1000:/rootless:x:${uid}:${gid}:/' /etc/passwd && sed -i 's/^rootless:x:1000:/rootless:x:${gid}:/' /etc/group && mkdir -p /run/user/${uid} && chown -R ${uid}:${gid} ${HOME} /run/user/${uid} /certs\nUSER rootless\n` });
  return image;
}

/** Lo que un Docker sin privilegios necesita para arrancar dentro de un contenedor, y nada más. `folder`, donde dejar su filtro. */
export async function rootlessOptions(folder, { apparmor, selinux }) {
  await writeFile(join(folder, "filtro.json"), JSON.stringify(FILTER));
  return ["--security-opt", `seccomp=${join(folder, "filtro.json")}`, "--security-opt", "systempaths=unconfined",
    ...(apparmor ? ["--security-opt", `apparmor=${existsSync(APPARMOR) ? "rootlesskit" : "unconfined"}`] : []), ...(selinux ? ["--security-opt", "label=disable"] : []), "--device", "/dev/net/tun"];
}

async function create(root, state, env) {
  const name = nameOf(root);
  const folder = dockerFolder(root, env);
  const { apparmor, selinux } = await machineDocker(env);
  const image = await ownImage(env);
  await mkdir(join(folder, "certs"), { recursive: true, mode: 0o700 });
  await writeFile(join(folder, "tapado"), COVER);
  const mounts = await projectMounts(root, env);
  await docker(["rm", "-f", name], { env });
  // Su propia red: los contenedores de las demás no llegan a él, ni él a ellos.
  if ((await docker(["network", "inspect", name], { env })).code !== 0) await must(["network", "create", "--label", "nilo=docker", name], { env });
  await must(["run", "-d", "--name", name, "--hostname", "docker", "--network", name, "--label", "nilo=docker", "--label", `nilo.project=${root}`, "--label", `nilo.mounts=${sha256(mounts).slice(0, 16)}`,
    "--memory", `${state.memory_mb}m`, "--memory-swap", `${state.memory_mb}m`, "--cpus", String(state.cpus), "--pids-limit", "4096",
    ...await rootlessOptions(folder, { apparmor, selinux }), "--tmpfs", "/tmp:mode=1777", "-e", `TMPDIR=${HOME}`, "-e", `DOCKER_HOST=unix:///run/user/${process.getuid()}/docker.sock`,
    "-p", `127.0.0.1:${state.port}:2376`, ...mount(join(folder, "certs"), "/certs"), "--mount", `type=volume,source=${name},target=${HOME}/.local/share/docker`, ...mounts,
    "--entrypoint", "sh", image, "-c", KEEP], { env, timeout: 5 * 60_000 });
}

/** Si este Linux sólo deja aislar a los programas que tienen perfil (Ubuntu desde 24.04). */
const restricted = () => { try { return readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"; } catch { return false; } };

/** Espera a que conteste. Si el contenedor se cae, dice por qué. */
async function ready(root, env) {
  const name = nameOf(root);
  for (const limit = Date.now() + READY_MS; Date.now() < limit;) {
    if ((await docker(["exec", name, "docker", "version", "--format", "{{.Server.Version}}"], { env, timeout: 15_000 })).code === 0 && existsSync(join(dockerCertificates(root, env), "ca.pem"))) return;
    if ((await docker(["container", "inspect", "-f", "{{.State.Running}}", name], { env })).stdout !== "true") break;
    await new Promise((done) => { setTimeout(done, 250); });
  }
  const { stdout, stderr } = await docker(["logs", "--tail", "40", name], { env });
  const said = `${stdout}\n${stderr}`;
  if (restricted() && !existsSync(APPARMOR)) {
    const profile = join(dockerFolder(root, env), "apparmor-rootlesskit");
    await writeFile(profile, APPARMOR_PROFILE);
    throw problem("PROJECT-DOCKER-APPARMOR", t("la protección de este Linux (AppArmor) no lo deja arrancar"), [`sudo cp ${profile} ${APPARMOR}`, `sudo apparmor_parser -r ${APPARMOR}`, t("Después, otra vez: nilo docker:on")]);
  }
  throw problem("PROJECT-DOCKER-FAILED", t`el Docker del proyecto no arrancó: ${said.split("\n").filter((line) => line.trim()).slice(-3).join(" ").slice(0, 600)}`);
}

/** Lo enciende si está apagado, y lo monta otra vez si falta o si cambió lo que puede ver (`exact`). Lo que estaba en marcha dentro vuelve a arrancar. */
async function up(root, env, { exact = false } = {}) {
  return withLock(join(ownerHome(env), "locks"), nameOf(root), async () => {
    const state = readProjectDocker(root, env);
    if (!state) return null;
    const name = nameOf(root);
    const seen = await docker(["container", "inspect", "-f", '{{.State.Running}} {{index .Config.Labels "nilo.mounts"}}', name], { env });
    if (seen.missing) await machineDocker(env);
    const [running, mounts] = seen.code === 0 ? seen.stdout.split(" ") : ["false", null];
    const changed = mounts === null || ((exact || running !== "true") && mounts !== sha256(await projectMounts(root, env)).slice(0, 16));
    const open = changed && running === "true" ? (await docker(["exec", name, "docker", "ps", "-q"], { env })).stdout.split("\n").filter(Boolean) : [];
    if (changed) {
      if (!(await portFree(state.port)) && running !== "true") state.port = await freePort();
      await create(root, state, env);
    } else if (running !== "true") await must(["start", name], { env });
    if (changed || running !== "true") {
      await ready(root, env);
      // Sólo le hacía falta para arrancar. Cerrada, montar desde `/tmp` una carpeta que este Docker no ve falla, en vez de dar una vacía.
      await must(["exec", "-u", "0", name, "chmod", "0555", "/tmp"], { env });
    }
    if (open.length) await docker(["exec", name, "docker", "start", ...open], { env });
    const address = await must(["container", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name], { env });
    if (address !== state.address || changed) await writeJsonAtomic(join(dockerFolder(root, env), "state.json"), { ...state, address });
    return { ...state, address };
  }, { timeoutMs: 20 * 60_000 });
}
const portFree = (port) => new Promise((done) => { const server = createServer().once("error", () => done(false)).listen(port, "127.0.0.1", () => server.close(() => done(true))); });

/**
 * El Docker del proyecto listo para usarse, o null si no tiene. No lanza: si no arranca,
 * `problem` dice por qué y las variables siguen apuntando a él, así que una orden falla en
 * vez de acabar en el Docker del equipo. `exact`, para quien trabaja encerrado: que vea justo lo que puede ver.
 */
export async function useProjectDocker(root, { env = process.env, exact = false } = {}) {
  if (insideWall() || !readProjectDocker(root, env)) return null;
  let failed = null;
  try { await up(root, env, { exact }); } catch (error) { failed = error.message; }
  return { environment: dockerEnvironment(root, env), certificates: dockerCertificates(root, env), problem: failed };
}

const LIMITS = Object.freeze([
  t("Lo que abra un contenedor se ve en address, no en localhost."),
  t("Los contenedores comparten el tope de memoria y procesador del proyecto: no lo hay para cada uno."),
  t("Sólo se puede montar la carpeta del proyecto; los ficheros con claves se ven tapados."),
]);

/** `nilo docker:on [--memory MB] [--cpus N]`: le pone su Docker al proyecto, o cambia sus topes. */
export async function projectDockerOn({ project = ".", memory, cpus, env = process.env } = {}) {
  const root = await resolveProject(project);
  attended(env, t("encender"));
  const total = Math.floor(totalmem() / 1024 / 1024);
  const cores = availableParallelism();
  const within = (value, flag, least, most) => { const number = Number(value); if (!Number.isInteger(number) || number < least || number > most) throw problem("PROJECT-DOCKER-LIMIT", t`${flag} es un número entero de ${least} a ${most}`); return number; };
  const before = readProjectDocker(root, env);
  const state = { schema_version: "1.0.0", root, port: before?.port ?? await freePort(), address: before?.address ?? null,
    memory_mb: memory === undefined ? before?.memory_mb ?? Math.min(2048, Math.max(512, Math.floor(total / 4))) : within(memory, "--memory", 256, total),
    cpus: cpus === undefined ? before?.cpus ?? Math.max(1, Math.floor(cores / 2)) : within(cpus, "--cpus", 1, cores), created_at: before?.created_at ?? new Date().toISOString() };
  await machineDocker(env);
  await mkdir(dockerFolder(root, env), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(join(dockerFolder(root, env), "state.json"), state);
  try {
    if (before && (before.memory_mb !== state.memory_mb || before.cpus !== state.cpus)) await docker(["update", "--memory", `${state.memory_mb}m`, "--memory-swap", `${state.memory_mb}m`, "--cpus", String(state.cpus), nameOf(root)], { env });
    await up(root, env, { exact: true });
  } catch (error) {
    // Lo que no llegó a arrancar no queda encendido a medias.
    if (!before) await discard(root, env);
    throw error;
  }
  return { ...await projectDockerStatus({ project: root, env }), use: exportedLines(dockerEnvironment(root, env)),
    then: t("las sesiones de Claude que abras, el chat y las pruebas que corre Nilo ya lo usan; en una sesión abierta, o en tu terminal, copia las líneas de use") };
}

/** `nilo docker:status`: si este proyecto tiene su Docker, qué gasta y qué hay dentro. No lo enciende. */
export async function projectDockerStatus({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  if (insideWall()) return { on: Boolean(env.DOCKER_HOST), ...(env.DOCKER_HOST ? { address: env.NILO_DOCKER_ADDRESS ?? null, limits: LIMITS } : {}) };
  const state = readProjectDocker(root, env);
  if (!state) return { on: false, command: "nilo docker:on" };
  const name = nameOf(root);
  const running = (await docker(["container", "inspect", "-f", "{{.State.Running}}", name], { env })).stdout === "true";
  const inside = async (...args) => (running ? (await docker(["exec", name, "docker", ...args], { env })).stdout.split("\n").filter(Boolean) : []);
  return { on: true, running, ...(running ? { using: (await docker(["stats", "--no-stream", "--format", "{{.MemUsage}} · {{.CPUPerc}}", name], { env })).stdout,
    containers: await inside("ps", "-a", "--format", "{{.Names}} ({{.Status}})"), volumes: await inside("volume", "ls", "--format", "{{.Name}}"), disk: await inside("system", "df", "--format", "{{.Type}}: {{.Size}}") }
    : { why: t`apagado: se enciende solo al usarlo, y se apaga tras ${IDLE_MINUTES} minutos sin contenedores` }),
  address: state.address, memory_mb: state.memory_mb, cpus: state.cpus, limits: LIMITS };
}

/** Quita del equipo todo lo del Docker de un proyecto. */
async function discard(root, env) {
  const name = nameOf(root);
  await docker(["rm", "-f", name], { env });
  const { code, stderr } = await docker(["volume", "rm", "-f", name], { env });
  await docker(["network", "rm", name], { env });
  if (code !== 0) throw problem("PROJECT-DOCKER-FAILED", t`no se pudo borrar lo que guardaba: ${stderr.slice(0, 200)}`);
  await rm(dockerFolder(root, env), { recursive: true, force: true });
}

/** `nilo docker:off [--yes]`: lo quita con todo lo que guarda. Antes dice qué se pierde, y sin `--yes` no borra nada. */
export async function projectDockerOff({ project = ".", yes = false, env = process.env } = {}) {
  const root = await resolveProject(project);
  attended(env, t("quitar"));
  if (!readProjectDocker(root, env)) return { on: false, why: t("este proyecto no tiene su propio Docker") };
  if (!yes) {
    // Para saber qué hay dentro tiene que estar encendido.
    const failed = (await useProjectDocker(root, { env })).problem;
    const { containers = [], volumes = [], disk = [] } = await projectDockerStatus({ project: root, env });
    if (failed || containers.length || volumes.length) {
      return { on: true, removed: false, loses: { containers, volumes, disk }, ...(failed ? { problem: failed } : {}),
        why: volumes.length ? t("se borran sus contenedores, sus imágenes y los datos que guardan, como los de una base de datos: no se pueden recuperar") : t("se borran sus contenedores y sus imágenes"),
        command: "nilo docker:off --yes" };
    }
  }
  await withLock(join(ownerHome(env), "locks"), nameOf(root), () => discard(root, env));
  return { on: false, removed: true };
}
