import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { exists, resolveProject, safeRelativePath } from "#core/paths";
import { takeTurn } from "#core/machine-load";
import { runOwned } from "#core/owned-command";
import { pidExists } from "#core/process-table";
import { either, t } from "#core/texts";
import { insideWall } from "#core/wall";
import { minimumFreeMemory } from "#agents/admission";
import { machineDockerEnvironment, readProjectDocker } from "#execution/docker-access";
import { mountSavedTree } from "#execution/block-tree";
import { redactSecrets } from "#execution/redact-secrets";
import { commandTimeoutMinutes } from "#execution/execution";
import { useProjectDocker } from "#execution/project-docker";
import { listQualityValidations, saveContainerValidation } from "#quality/quality-validations";

/**
 * Si lo que se va a guardar arranca en su contenedor (CM1, 1.8.0): construye desde un
 * árbol con sólo eso, lo arranca, espera su señal y lo quita. La suite corre en un árbol
 * con las dependencias, las compilaciones y el `.env` del equipo enlazados: es rápida, y
 * esconde el fichero que nadie guardó y el manifiesto que el Dockerfile no copia.
 *
 * Nada de aquí toca lo que ya corre: de un compose se quitan los puertos, los nombres y
 * las redes y volúmenes compartidos, y si monta algo de fuera del proyecto no se arranca.
 * Sin Docker, o sin poder aislarlo, el resultado es `UNCHECKED` con su motivo: no reprueba.
 */

const CHECK_LABEL = "nilo.check";
const OWNER_LABEL = "nilo.check.pid";
/** Lo que se le da para estar listo, y lo que tiene que aguantar en marcha si no dice cómo se sabe. */
const READY_MS = 120_000;
const STEADY_MS = 10_000;
/** Un puerto publicado acepta aunque dentro no escuche nadie, y corta enseguida: el de verdad se queda abierto. */
const HELD_MS = 700;
/** Lo que necesita `docker` y nada más: un compose mete en sus contenedores las variables que encuentra. */
const PASSED = /^(?:path|pathext|home|userprofile|systemroot|windir|systemdrive|comspec|temp|tmp|tmpdir|appdata|localappdata|programdata|programfiles.*|xdg_.*|docker_.*|nilo_docker_address|https?_proxy|no_proxy)$/i;

const isCompose = (file) => /\.ya?ml$/i.test(file);
const slashes = (path) => path.split(sep).join("/");
const tail = (text, lines = 40) => redactSecrets(String(text ?? "").trim().split(/\r?\n/).slice(-lines).join("\n"));
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** Un patrón de `.dockerignore`. */
function ignoreRule(line) {
  const negated = line.startsWith("!");
  const pattern = (negated ? line.slice(1) : line).trim().replace(/^\.?\/+/, "").replace(/\/+$/, "");
  const source = pattern.split(/(\*\*\/?|\*|\?)/).map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("");
  return { negated, matches: new RegExp(`^${source}(?:/.*)?$`) };
}

/** Si alguna de `paths` entra en el contenedor: está en su carpeta y no la deja fuera su `.dockerignore`. Sin saber qué cambió, sí. */
export async function containerTouched(root, { file, context = "." }, paths) {
  if (!paths?.length) return true;
  const ignored = await readFile(join(root, `${file}.dockerignore`), "utf8").catch(() => readFile(join(root, context, ".dockerignore"), "utf8")).catch(() => "");
  const rules = ignored.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#")).map(ignoreRule);
  const base = context === "." ? "" : `${context}/`;
  return paths.map((path) => slashes(path)).some((path) => {
    // Quitar algo del contexto también cambia lo que entra.
    if (path === file || path === `${file}.dockerignore` || path === `${base}.dockerignore`) return true;
    if (!path.startsWith(base)) return false;
    const inside = path.slice(base.length);
    return !rules.reduce((out, rule) => (rule.matches.test(inside) ? !rule.negated : out), false);
  });
}

/** Lo que una comprobación necesita para hablar con su Docker, o por qué no puede. */
async function connect(root) {
  const own = await useProjectDocker(root);
  if (own?.problem) return { why: own.problem.split("\n")[0] };
  if (insideWall() && !process.env.DOCKER_HOST) return { why: t("desde el chat no se alcanza el Docker del equipo, y este proyecto no tiene el suyo (nilo docker:on)") };
  const environment = { ...(own || insideWall() ? process.env : machineDockerEnvironment(process.env)), ...own?.environment };
  const env = { ...Object.fromEntries(Object.entries(environment).filter(([name]) => PASSED.test(name))), COMPOSE_ANSI: "never" };
  /** Lo que tarda y puede quedarse a medias: construir y arrancar. */
  const work = (args, { cwd, timeoutMs }) => runOwned({ command: "docker", args, cwd, env, timeoutMs, root });
  /** Una pregunta corta. */
  const run = (args, { cwd = root, timeoutMs = 60_000 } = {}) => new Promise((done) => {
    execFile("docker", args, { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, started: error?.code !== "ENOENT", stdout, stderr }));
  });
  const version = await run(["version", "--format", "{{.Server.Version}}"]);
  if (version.code !== 0) return { why: version.started ? t`Docker no contesta: ${tail(version.stderr, 1)}` : t("este equipo no tiene Docker") };
  // Un constructor propio del equipo puede no dejar la imagen donde se arranca si no se le pide; el antiguo no conoce la opción.
  const load = (await run(["buildx", "version"])).code === 0 ? ["--load"] : [];
  return { run, work, load, address: env.NILO_DOCKER_ADDRESS ?? null };
}

const lines = ({ stdout }) => stdout.split("\n").map((line) => line.trim()).filter(Boolean);

/** Quita todo lo que lleva la etiqueta de una comprobación. */
async function sweep(run, filter) {
  const boxes = lines(await run(["ps", "-aq", "--filter", `label=${filter}`]));
  if (boxes.length) await run(["rm", "-f", "-v", ...boxes], { timeoutMs: 120_000 });
  for (const [kind, list, remove] of [["network", ["ls", "-q"], ["rm"]], ["volume", ["ls", "-q"], ["rm", "-f"]], ["image", ["ls", "-q"], ["rm", "-f"]]]) {
    const found = [...new Set(lines(await run([kind, ...list, "--filter", `label=${filter}`])))];
    if (found.length) await run([kind, ...remove, ...found]);
  }
}

/** Lo que dejó una comprobación cuyo Nilo murió sin poder quitarlo. */
async function sweepLost(run) {
  const format = `{{.Label "${CHECK_LABEL}"}} {{.Label "${OWNER_LABEL}"}}`;
  const seen = lines(await run(["ps", "-a", "--filter", `label=${CHECK_LABEL}`, "--format", format]));
  for (const [check, pid] of [...new Set(seen)].map((line) => line.split(" "))) if (!pidExists(Number(pid))) await sweep(run, `${CHECK_LABEL}=${check}`);
}

/** Lo de un compose que alcanza el equipo o lo que ya corre. */
function reaches(config, tree) {
  const outside = (path) => { const at = relative(tree, resolve(tree, path)); return at === ".." || at.startsWith(`..${sep}`) || resolve(at) === at; };
  const found = [];
  for (const [name, service] of Object.entries(config.services ?? {})) {
    for (const volume of service.volumes ?? []) if (volume.type === "bind" && outside(volume.source)) found.push(t`${name} monta ${volume.source}`);
    for (const field of ["network_mode", "pid", "ipc", "uts", "userns_mode"]) if (/^(?:host$|container:)/.test(service[field] ?? "")) found.push(t`${name} usa ${field}: ${service[field]}`);
    if (service.privileged) found.push(t`${name} pide privileged`);
    if (service.devices?.length) found.push(t`${name} usa dispositivos del equipo`);
    if ((service.volumes_from ?? []).some((from) => from.startsWith("container:"))) found.push(t`${name} usa los volúmenes de otro contenedor`);
    if (service.build?.context && !/^\w+:\/\/|^git@/.test(service.build.context) && outside(service.build.context)) found.push(t`${name} se construye desde ${service.build.context}`);
  }
  for (const [name, volume] of Object.entries(config.volumes ?? {})) if (volume?.driver_opts) found.push(t`el volumen ${name} apunta a un sitio del equipo`);
  for (const [name, value] of Object.entries({ ...config.secrets, ...config.configs })) if (value?.file && outside(value.file)) found.push(t`${name} lee ${value.file}`);
  return found;
}

/** El compose, para arrancar aparte de lo que ya corre: sin nombres, puertos ni redes o volúmenes que comparta con nadie. */
function isolated(config, { name, labels, port, address }) {
  const images = new Map(Object.entries(config.services ?? {}).filter(([, service]) => service.build).map(([id, service]) => [service.image ?? `${config.name}-${id}`, `${name}-${id}`]));
  const services = Object.fromEntries(Object.entries(config.services ?? {}).map(([id, { container_name: _name, ports = [], restart: _restart, networks, ...service }]) => {
    const opened = ports.filter((entry) => Number(entry.target) === port);
    return [id, { ...service, labels: { ...service.labels, ...labels },
      // Con su nombre de siempre, construirla movería la imagen que está en uso.
      ...(service.build ? { image: `${name}-${id}`, build: { ...service.build, labels: { ...service.build.labels, ...labels } } } : images.has(service.image) ? { image: images.get(service.image) } : {}),
      ...(opened.length ? { ports: [{ mode: "ingress", target: port, protocol: "tcp", ...(address ? {} : { host_ip: "127.0.0.1" }) }] } : {}),
      ...(service.deploy ? { deploy: { ...service.deploy, restart_policy: undefined } } : {}),
      ...(networks ? { networks: Object.fromEntries(Object.entries(networks).map(([key, value]) => [key, value?.aliases ? { aliases: value.aliases } : null])) } : {}) }];
  }));
  const own = (entries) => Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => [key, { labels: { ...value?.labels, ...labels }, ...(value?.internal ? { internal: true } : {}) }]));
  return { ...config, name, services, networks: own(config.networks), volumes: own(config.volumes) };
}

const failure = (cause, detail, output = "") => ({ status: "FAIL", cause, detail, output });
const unchecked = (why) => ({ status: "UNCHECKED", why });

/** Si en `host:port` hay alguien: la conexión sigue abierta. */
const listening = (host, port) => new Promise((done) => {
  const socket = createConnection({ host, port });
  const end = (value) => { clearTimeout(timer); socket.destroy(); done(value); };
  const timer = setTimeout(() => end(!socket.connecting), HELD_MS);
  socket.once("error", () => end(false)).once("close", () => end(false)).once("data", () => end(true)).resume();
});

/**
 * Espera a que lo arrancado esté listo: sano, si dice cómo se sabe; con el puerto
 * declarado abierto; y lo demás, en marcha un rato. En un compose, uno que termina bien
 * (una migración) también vale.
 */
async function waitReady(docker, { filter, port, compose, readyMs = READY_MS }) {
  const { run, address } = docker;
  const last = async (id) => { const { stdout, stderr } = await run(["logs", "--tail", "40", id]); return tail(`${stdout}\n${stderr}`); };
  for (const limit = Date.now() + readyMs; ; await pause(500)) {
    const ids = lines(await run(["ps", "-aq", "--no-trunc", "--filter", `label=${filter}`]));
    const boxes = ids.length ? JSON.parse((await run(["inspect", ...ids])).stdout || "[]") : [];
    const waiting = [];
    let how = "running";
    let opened = !port;
    for (const box of boxes) {
      const name = box.Config.Labels["com.docker.compose.service"] ?? t("el contenedor");
      const { Status: state, ExitCode: code, Health: health, StartedAt: started, OOMKilled: starved } = box.State;
      if (state === "exited" || state === "dead") {
        if (code === 0 && compose) continue;
        return failure("container-start", t`${name} se cerró nada más arrancar (código ${code}${either(starved, ", sin memoria", "")})`, await last(box.Id));
      }
      if (health?.Status === "unhealthy") return failure("container-start", t`${name} arranca, pero su comprobación de salud falla: ${tail(health.Log?.at(-1)?.Output, 2)}`, await last(box.Id));
      const published = port ? box.NetworkSettings.Ports?.[`${port}/tcp`]?.[0]?.HostPort : null;
      if (published && await listening(address ?? "127.0.0.1", Number(published))) opened = true;
      if (health) { how = "healthy"; if (health.Status !== "healthy") waiting.push({ id: box.Id, why: t`${name} no llega a estar sano` }); }
      else if (!published && Date.now() - Date.parse(started) < STEADY_MS) waiting.push({ id: box.Id, why: t`${name} no se queda en marcha` });
    }
    if (boxes.length && !waiting.length && opened) return { status: "PASS", how: how === "running" && port ? "port" : how };
    if (Date.now() < limit) continue;
    const [first] = waiting;
    return failure("container-start", t`${opened ? first?.why ?? t("no arrancó ningún contenedor") : t`nadie contesta en el puerto ${port}`} tras ${readyMs / 1000} s`, boxes.length ? await last(first?.id ?? boxes[0].Id) : "");
  }
}

/** Construye y arranca `check` desde `tree`, un árbol con sólo lo que se guarda. */
async function build(root, docker, { check, tree, name, labels, scratch, readyMs }) {
  const { run } = docker;
  const { file, context = ".", port = null, env_file: envFile = null, build_only: buildOnly = false } = check;
  if (!await exists(join(tree, file))) return failure("container-build", t`${file} no está guardado en el proyecto`);
  if (envFile && !await exists(join(tree, envFile))) return failure("container-build", t`${envFile} no está guardado en el proyecto`);
  const timeoutMs = await commandTimeoutMinutes(root) * 60_000;
  const step = async (cause, detail, args, options) => { const result = await docker.work(args, { cwd: tree, timeoutMs, ...options }); return result.code === 0 ? null : failure(cause, result.timedOut ? t`${detail}: tardaba más de ${timeoutMs / 60_000} min` : detail, tail(result.output)); };
  const flags = labels.flatMap((label) => ["--label", label]);
  if (!isCompose(file)) {
    const broken = await step("container-build", t`no se puede construir ${file} con lo que guarda el proyecto`, ["build", ...docker.load, "-t", name, ...flags, "-f", join(tree, file), join(tree, context)]);
    if (broken) return broken;
    if (buildOnly) return { status: "PASS", how: "built" };
    const stopped = await step("container-start", t("el contenedor no arranca"), ["run", "-d", ...flags, ...(port ? ["-p", docker.address ? String(port) : `127.0.0.1::${port}`] : []), ...(envFile ? ["--env-file", join(tree, envFile)] : []), name], { timeoutMs: 120_000 });
    return stopped ?? waitReady(docker, { filter: labels[0], port, compose: false, readyMs });
  }
  // Un compose puede nombrar el `.env` del equipo, que no se guarda: el de ejemplo ocupa su sitio.
  if (envFile && !await exists(join(dirname(join(tree, file)), ".env"))) await copyFile(join(tree, envFile), join(dirname(join(tree, file)), ".env"));
  const read = await run(["compose", "-f", join(tree, file), ...(envFile ? ["--env-file", join(tree, envFile)] : []), "config", "--format", "json"], { cwd: tree });
  if (read.code !== 0) return /is not a docker command|unknown (?:shorthand )?flag/.test(read.stderr) ? unchecked(t("este Docker no tiene compose")) : failure("container-build", t`${file} no se puede leer con lo que guarda el proyecto`, tail(read.stderr));
  const config = JSON.parse(read.stdout);
  const outside = reaches(config, tree);
  if (outside.length && !buildOnly) return unchecked(t`arrancarlo tocaría el equipo: ${outside.slice(0, 3).join("; ")}. Se puede comprobar sólo que se construye (--build-only)`);
  if (port && !Object.values(config.services ?? {}).some((service) => (service.ports ?? []).some((entry) => Number(entry.target) === port))) return failure("container-start", t`ningún servicio de ${file} abre el puerto ${port}`);
  const own = join(scratch, "compose.json");
  await writeFile(own, JSON.stringify(isolated(config, { name, labels: Object.fromEntries(labels.map((label) => label.split("="))), port, address: docker.address })));
  const compose = (...args) => ["compose", "-p", name, "-f", own, "--project-directory", tree, ...args];
  const broken = await step("container-build", t`no se puede construir ${file} con lo que guarda el proyecto`, compose("build"));
  if (broken) return broken;
  if (buildOnly) return { status: "PASS", how: "built" };
  const stopped = await step("container-start", t`${file} no arranca`, compose("up", "-d", "--no-build"));
  return stopped ?? waitReady(docker, { filter: labels[0], port, compose: true, readyMs });
}

/**
 * Corre las comprobaciones `checks` (`{ id, container }`) sobre un árbol que monta
 * `mount({ inside })`; `inside`, dentro del proyecto, que es lo único que ve su Docker.
 * Devuelve cada una con su `result`. Lo suyo se quita en todos los finales.
 */
export async function runContainerChecks(root, { checks, mount, readyMs }) {
  if (!checks.length) return [];
  const docker = await connect(root);
  if (!docker.run) return checks.map((check) => ({ ...check, result: unchecked(docker.why) }));
  const results = [];
  const turn = await takeTurn({ program: t`contenedor ${checks.map((check) => check.id).join(", ")}`, root, minimum: await minimumFreeMemory(root) });
  try {
    await sweepLost(docker.run);
    for (const check of checks) {
      const tree = await mount({ inside: Boolean(readProjectDocker(root)) || insideWall() });
      const name = `nilo-check-${randomUUID().slice(0, 8)}`;
      const labels = [`${CHECK_LABEL}=${name}`, `${OWNER_LABEL}=${process.pid}`];
      // Va con el árbol: también si una señal mata a Nilo a medias.
      tree.closing.push(() => sweep(docker.run, labels[0]));
      const startedAt = Date.now();
      try { results.push({ ...check, result: { ...await build(root, docker, { check: check.container, tree: tree.path, name, labels, scratch: dirname(tree.path), readyMs }), seconds: Math.round((Date.now() - startedAt) / 1000) } }); }
      finally { await tree.release(); }
    }
  } finally { await turn.release(); }
  return results;
}

/** Lo que un resultado dice en una línea. */
const HOW = Object.freeze({ healthy: t("arrancó y su comprobación de salud pasa"), port: t("arrancó y contesta en su puerto"), running: t("arrancó y siguió en marcha"), built: t("se construye; no se comprobó que arranque") });

/** Un resultado, como lo lee la comprobación conjunta de un bloque: una validación más. */
export const asSuiteEntry = ({ id, command, units, result }) => ({ id, category: "container", command, units, exit_code: result.status === "PASS" ? 0 : 1, stdout: "",
  ...(result.status === "PASS" ? { checked: HOW[result.how], stderr: "" } : { cause: result.cause, stderr: [result.output, `${result.cause}: ${result.detail}`].filter(Boolean).join("\n") }) });

/**
 * `nilo quality:container`: comprueba que lo que git guardaría ahora construye y arranca en
 * su contenedor. Con `apply`, si pasa, queda como validación y corre al cerrar cada bloque
 * que lo toque; con sólo `id`, repite la registrada.
 */
export async function checkProjectContainer({ project = ".", id = "container", file, context, port, envFile, buildOnly = false, apply = false, readyMs } = {}) {
  const root = await resolveProject(project);
  const known = (await listQualityValidations(root)).validations.find((entry) => entry.id === id && entry.container);
  if (!file && !known) throw new Error(t("CONTAINER-FILE-REQUIRED: di con qué se construye: --file Dockerfile, o --file compose.yml"));
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) throw new Error(t("CONTAINER-PORT-INVALID: --port es el puerto que el programa abre dentro del contenedor"));
  const inside = (value, flag) => slashes(safeRelativePath(value, flag));
  const container = !file ? known.container : { file: inside(file, "--file"), ...(context && context !== "." ? { context: inside(context, "--context") } : {}), ...(port ? { port } : {}),
    ...(envFile ? { env_file: inside(envFile, "--env-file") } : {}), ...(buildOnly ? { build_only: true } : {}) };
  let unsaved = [];
  const [{ result }] = await runContainerChecks(root, { checks: [{ id, container }], readyMs, mount: async (options) => { const tree = await mountSavedTree(root, options); unsaved = tree.changes; return tree; } });
  if (apply && result.status !== "PASS") {
    throw new Error(t`CONTAINER-NOT-PROVEN: no se registró, porque ahora no pasa: ${result.why ?? `${result.cause}: ${result.detail}`}${result.output ? `\n${result.output}` : ""}`);
  }
  const saved = apply ? await saveContainerValidation(root, { id, container }) : null;
  return { status: result.status, ...(result.status === "PASS" ? { checked: HOW[result.how] } : result.status === "FAIL" ? { cause: result.cause, detail: result.detail, output: result.output } : { why: result.why }),
    seconds: result.seconds ?? 0, id, container, registered: Boolean(saved ?? known), ...(unsaved.length ? { uncommitted: unsaved.slice(0, 20), note: t("lo de uncommitted se probó, pero aún no está en git") } : {}) };
}
