import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { exists, ownerHome, resolveProject } from "#core/paths";
import { humanReads } from "#core/terminal";
import { t, toOwner } from "#core/texts";
import { insideWall } from "#core/wall";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { redactSecrets } from "#execution/redact-secrets";
import { spendAuthorization } from "#execution/authorized-command";
import { machineDockerEnvironment } from "#execution/docker-access";
import { DOCKER_IMAGE, docker as ask, machineDocker, rootlessOptions } from "#execution/project-docker";
import { projectInventory } from "#execution/move/inventory";

/**
 * Llevar un proyecto entero a otro equipo (MU1, 1.8.0). `nilo project:pack` guarda en una
 * carpeta lo que necesita para funcionar y lo instala una vez en un Docker vacío y sin red
 * antes de darlo por bueno; `nilo project:rehearse` repite ese ensayo.
 *
 * El ensayo corre el mismo instalador que correrá el otro equipo, que comprueba cada
 * fichero por su huella y cada tabla por sus filas: no hay otra comprobación que pueda
 * decir algo distinto. Todo sale cifrado de Docker al disco, así que ninguna clave pasa
 * por un fichero en claro, y la del paquete va aparte y no se enseña.
 */

const TOOL = "nilo-mudanza:1";
const TOOL_FILES = Object.freeze(["huellas.sh"]);
const REHEARSAL_MS = 60 * 60_000;
const own = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const quoted = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const failure = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });
const mb = (bytes) => Math.ceil(bytes / 1024 / 1024);
const lastLines = (text, count = 3) => redactSecrets(String(text).trim().split("\n").slice(-count).join(" ").slice(0, 600));

/** La herramienta del paquete: `age`, que cifra, y `tar`. Va dentro, y el otro equipo no baja nada. */
async function buildTool(env) {
  if ((await ask(["image", "inspect", TOOL], { env })).code === 0) return;
  const scripts = await Promise.all(TOOL_FILES.map(async (name) => `COPY --chmod=755 <<'FIN' /usr/local/bin/${name.replace(/\.sh$/, "")}\n${(await readFile(own(name), "utf8")).replaceAll("\r\n", "\n")}FIN`));
  const { code, stderr } = await ask(["build", "-q", "-t", TOOL, "-"], { env, timeout: 10 * 60_000, input: `FROM alpine:3\nRUN apk add --no-cache age tar\n${scripts.join("\n")}\n` });
  if (code !== 0) throw failure("MOVE-TOOL", t`no se pudo preparar la herramienta que cifra (la primera vez necesita internet): ${lastLines(stderr)}`);
}

/** Corre `steps` (argumentos de docker) uno detrás de otro, con la salida de cada uno en el siguiente, hasta `file`. Devuelve lo que dijo cada uno por el canal de errores. */
async function stream(steps, file, { env, input = null }) {
  const said = steps.map(() => "");
  const children = steps.map((args) => spawn("docker", args, { env: machineDockerEnvironment(env), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }));
  const ends = children.map((child, index) => new Promise((done, fail) => {
    child.stderr.setEncoding("utf8").on("data", (chunk) => { said[index] += chunk; });
    child.once("error", fail).once("close", (code) => (code === 0 ? done() : fail(failure("MOVE-COPY", t`no se pudo copiar: ${lastLines(said[index])}`))));
  }));
  const links = [...(input === null ? [] : [pipeline(Readable.from([input]), children[0].stdin)]),
    ...children.slice(1).map((child, index) => pipeline(children[index].stdout, child.stdin)), pipeline(children.at(-1).stdout, file ? createWriteStream(file, { mode: 0o644 }) : new Drain())];
  if (input === null) children[0].stdin.end();
  // El motivo es el de quien falló, no el del canal que se cortó por eso.
  const [ended, linked] = [await Promise.allSettled(ends), await Promise.allSettled(links)];
  const broken = [...ended, ...linked].find((entry) => entry.status === "rejected");
  if (broken) throw broken.reason;
  return said;
}
class Drain extends (await import("node:stream")).Writable { _write(chunk, encoding, done) { done(); } }

/** Un contenedor de la herramienta, sin red: los datos se montan de sólo lectura. */
const tool = (mounts, ...command) => ["run", "--rm", "-i", "--network", "none", ...mounts.flatMap(([source, target]) => ["--mount", `type=${/[\\/]/.test(source) ? "bind" : "volume"},source=${source},target=${target},readonly`]), TOOL, ...command];
const sealed = (recipient) => tool([], "age", "-r", recipient);

/** Qué hay en un sitio con datos: si es una carpeta, su tamaño y qué base la escribió, por sus ficheros. */
async function lookInside(env, sizes, mount) {
  const { code, stdout, stderr } = await ask(tool([[mount, "/d"]], "sh", "-c", `[ -d /d ] || { echo fichero; exit; }
du -sk /d | cut -f1
[ -z "$(find /d -maxdepth 3 -name PG_VERSION | head -1)" ] || echo postgres
[ -z "$(find /d -maxdepth 2 -name ibdata1 | head -1)" ] || echo MySQL
[ -z "$(find /d -maxdepth 2 -name WiredTiger | head -1)" ] || echo MongoDB
[ -z "$(find /d -maxdepth 2 \\( -name dump.rdb -o -name 'appendonly*' \\) | head -1)" ] || echo Redis
find /d -type f -size +0 \\( -name '*.db' -o -name '*.db3' -o -name '*.sqlite' -o -name '*.sqlite3' \\) | head -200 | while read -r f; do [ "$(head -c 13 "$f")" != 'SQLite format' ] || { echo SQLite; break; }; done`), { env, timeout: 10 * 60_000 });
  if (code !== 0) throw failure("MOVE-UNREADABLE", t`no se pudo mirar ${mount}: ${lastLines(stderr)}`);
  const [size, ...bases] = stdout.trim().split("\n");
  if (size === "fichero") return { directory: false };
  sizes.set(mount, Number(size) * 1024);
  return { postgres: bases.includes("postgres"), base: bases.find((name) => name !== "postgres") ?? null };
}

/** Una base, entera y del mismo instante que la cuenta de sus filas: las dos salen de la misma foto. */
async function dumpDatabase(database, store, { env, file, recipient, counts }) {
  const script = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS foto \\gset
\\setenv FOTO :foto
\\setenv USUARIO :USER
\\setenv BASE :DBNAME
\\! pg_dump -Fc --snapshot="$FOTO" -U "$USUARIO" -d "$BASE" || echo NILO-FALLO >&2
\\o | cat >&2
${counts}COMMIT;\n`;
  const [said] = await stream([["exec", "-i", store.container, "psql", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", store.user, "-d", database], sealed(recipient)], file, { env, input: script });
  if (said.includes("NILO-FALLO")) throw failure("MOVE-DATABASE", t`la base ${database} no se pudo copiar: ${lastLines(said)}`);
  const rows = said.split(/\r?\n/).filter((line) => line.startsWith(`${database}|`));
  return rows;
}

/** Los pasos de la instalación, con sus datos. Lo que hace cada uno está en `pasos.sh`. */
function installSteps(inventory, parts, architecture) {
  const volumes = inventory.stores.filter((store) => store.type === "volume");
  const target = (store) => (store.type === "volume" ? quoted(store.place) : `"$destino/${store.place === "." ? "" : store.place.replace(/["$`\\]/g, "\\$&")}"`);
  return [
    `NOMBRE=${quoted(inventory.name)}`, `ARQUITECTURA=${quoted(architecture)}`, `DONDE=${quoted(inventory.directory)}`, `FICHEROS=${quoted(inventory.flags.join(" "))}`,
    `VOLUMENES=${quoted(volumes.map((store) => store.place).join(" "))}`, `IMAGENES=${quoted(inventory.images.join(" "))}`,
    "@@", "comprueba_sitio", "imagenes imagenes.age", "proyecto proyecto.age proyecto.lista",
    ...volumes.map((store) => `crea_volumen ${quoted(store.place)} ${quoted(store.key)}`), ...inventory.networks.map((network) => `red ${quoted(network)}`),
    ...parts.map(({ store, id, databases }) => (store.kind === "files" ? `${store.type === "bind" ? `mkdir -p ${target(store)}; ` : ""}datos ${target(store)} ${id}.age ${id}.lista ${quoted(store.type === "volume" ? store.key : store.place)}`
      : `${store.type === "bind" ? `mkdir -p ${target(store)}; ` : ""}base ${quoted(store.service)} ${quoted(store.user)} ${id}.roles.age ${id}.lista ${databases.map((database, index) => `${quoted(database)} ${id}.${index}.age`).join(" ")}`)),
    "arranca", ""].join("\n");
}

/** `nilo project:pack [--name NOMBRE] [--out CARPETA] [--leave SITIO…]`. */
export async function packProject({ project = ".", name, out, leave = [], env = process.env } = {}) {
  const root = await resolveProject(project);
  if (insideWall() || env[UNATTENDED_ENV]) throw failure("MOVE-OWNER", t("guardar un proyecto entero lleva sus datos y sus claves: lo hace el propietario, en ese equipo y con él delante"));
  await machineDocker(env, { root: true });
  // Escrito por él en su terminal, la orden ya es el permiso.
  if (!(humanReads(process.stdout, env) && process.stdin.isTTY)) {
    const order = ["nilo project:pack", ...(name ? ["--name", name] : []), ...(out ? ["--out", out] : []), ...leave.flatMap((entry) => ["--leave", entry])].join(" ");
    const { authorized, question } = await spendAuthorization(root, { scope: "move", command: order, header: () => t("Copia total"), order,
      question: () => t("Esto lee todos los datos y las claves de tu proyecto y los guarda, cifrados, en una carpeta de este equipo. ¿Autorizas hacerlo una vez?") });
    if (!authorized) throw failure("HUMAN-GATE-AUTHORIZATION-PENDING", t`leer los datos y las claves del proyecto espera el permiso del propietario (${question.id} del gate del proyecto): nilo human-gate:list. Con su sí, repite la misma orden`);
  }
  await buildTool(env);
  const sizes = new Map();
  const inventory = await projectInventory(root, { docker: (args, options) => ask(args, { env, ...options }), inspect: (mount) => lookInside(env, sizes, mount), name, leave });
  if (inventory.refused.length) return { status: "REFUSED", name: inventory.name, refused: inventory.refused, note: t("No se guardó nada: un paquete al que le falta algo no sirve. Arregla cada punto y repite.") };

  const taken = new Date();
  const stamp = taken.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const target = resolve(out ?? join(ownerHome(env), "moves", `${inventory.name}-${stamp}`));
  if (await exists(target)) throw failure("MOVE-EXISTS", t`ya existe ${target}`);
  const building = `${target}.a-medias`;
  await rm(building, { recursive: true, force: true });
  await mkdir(dirname(target), { recursive: true });

  const imageSizes = (await Promise.all(inventory.images.map(async (image) => Number((await ask(["image", "inspect", "-f", "{{.Size}}", image], { env })).stdout) || 0)));
  const total = [...sizes.values(), ...imageSizes].reduce((sum, size) => sum + size, 0);
  const free = async (place) => { const { bavail, bsize } = await statfs(place); return bavail * bsize; };
  const inDocker = Number((await ask(tool([], "sh", "-c", "df -Pk / | tail -1 | awk '{print $4}'"), { env })).stdout) * 1024;
  // El ensayo guarda en Docker los programas dos veces (los carga y los abre) y los datos.
  for (const [where, has, needs] of [[dirname(target), await free(dirname(target)), total * 1.1], [t("Docker, para el ensayo"), inDocker, total * 2.5]]) {
    if (has < needs) throw failure("MOVE-SPACE", t`falta sitio en ${where}: hay ${mb(has)} MB y hacen falta unos ${mb(needs)}`);
  }

  await mkdir(building, { mode: 0o755 });
  const key = `${target}.clave`;
  try {
    const { code, stdout, stderr } = await ask(tool([], "age-keygen"), { env });
    const secret = /^AGE-SECRET-KEY-\S+$/m.exec(stdout)?.[0];
    const recipient = /age1\S+/.exec(`${stdout}\n${stderr}`)?.[0];
    if (code !== 0 || !secret || !recipient) throw failure("MOVE-TOOL", t("no se pudo crear la clave del paquete"));
    await writeFile(key, `${secret}\n`, { mode: 0o600 });
    const part = (file) => join(building, file);
    const plan = {};
    const files = async (id, mounts, args, input = null) => {
      // Una sola lectura: lo que se cifra y lo que se comprueba es lo mismo, aunque alguien escriba a la vez.
      const [listed] = await stream([[...tool(mounts, "sh", "-c", `mkfifo /tmp/c; huellas - </tmp/c >/tmp/l & tar -C /d --hard-dereference --numeric-owner -cf - "$@" | tee /tmp/c; wait; cat /tmp/l >&2`, "tar", ...args)], sealed(recipient)], part(`${id}.age`), { env, input });
      plan[`${id}.lista`] = listed.split(/\r?\n/).filter((line) => /^\\?[0-9a-f]{64} {2}/.test(line)).map((line) => `${line}\n`).join("");
    };
    await stream([["save", ...inventory.images], sealed(recipient)], part("imagenes.age"), { env });
    await files("proyecto", [[root, "/d"]], ["--null", "--no-recursion", "-T", "-"], inventory.files.map((file) => `./${file}\0`).join(""));
    const parts = [];
    const counts = await readFile(own("filas.sql"), "utf8");
    for (const [index, store] of inventory.stores.entries()) {
      const id = `datos${index + 1}`;
      if (store.kind === "files") {
        const excluded = [...(store.place === "." ? [".git", ".Nilo"] : []), ...store.exclude.map((folder) => (store.place === "." ? folder : folder.slice(store.place.length + 1)))];
        await files(id, [[store.mount, "/d"]], [...excluded.map((path) => `--exclude=./${path}`), "."]);
        parts.push({ store, id });
        continue;
      }
      const sql = async (text) => { const result = await ask(["exec", store.container, "psql", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", store.user, "-d", "template1", "-c", text], { env }); if (result.code !== 0) throw failure("MOVE-DATABASE", t`la base de ${store.service} no contesta: ${lastLines(result.stderr)}`); return result.stdout.split(/\r?\n/).filter(Boolean); };
      const databases = await sql("SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1");
      const roles = await ask(["exec", store.container, "pg_dumpall", "--roles-only", "-U", store.user], { env });
      if (roles.code !== 0) throw failure("MOVE-DATABASE", t`no se pudieron leer los usuarios de la base de ${store.service}: ${lastLines(roles.stderr)}`);
      // El usuario principal ya existe en una base recién creada.
      const kept = roles.stdout.split(/\r?\n/).filter((line) => ![`CREATE ROLE ${store.user};`, `CREATE ROLE "${store.user}";`].includes(line)).join("\n");
      await stream([sealed(recipient)], part(`${id}.roles.age`), { env, input: `${kept}\n` });
      const rows = [];
      for (const [number, database] of databases.entries()) rows.push(...await dumpDatabase(database, store, { env, file: part(`${id}.${number}.age`), recipient, counts }));
      plan[`${id}.lista`] = rows.map((line) => `${line}\n`).join("");
      parts.push({ store, id, databases });
    }
    const architecture = (await ask(["version", "-f", "{{.Server.Arch}}"], { env })).stdout.trim();
    const [head, steps] = installSteps(inventory, parts, architecture).split("@@\n");
    plan["pasos.sh"] = `${head}${await script("pasos.sh")}\n${steps}`;
    plan["filas.sql"] = counts.replaceAll("\r\n", "\n");
    await sealPlan(plan, { env, recipient, file: part("plan.age") });
    await stream([["save", TOOL]], part("herramienta.tar"), { env });
    await writeFile(part("instalar.sh"), await script("instalar.sh"), { mode: 0o755 });
    await writeFile(part(toOwner(() => t("LEEME.txt"))), toOwner(() => readme(inventory, taken)));
    for (const file of await readdir(building)) if (file !== "instalar.sh") await chmod(part(file), 0o644);
    await rename(building, target);
  } catch (error) {
    await rm(building, { recursive: true, force: true });
    await rm(key, { force: true });
    throw error;
  }
  const rehearsal = await rehearse(target, key, env);
  const bytes = (await Promise.all((await readdir(target)).map(async (file) => (await stat(join(target, file))).size))).reduce((sum, size) => sum + size, 0);
  return { status: rehearsal.status, name: inventory.name, package: target, key, size_mb: mb(bytes), taken_at: taken.toISOString(), rehearsal, stays: inventory.stays,
    note: t("La clave va en un fichero aparte: guárdala en otro sitio y no con el paquete; sin ella no se puede abrir. Lo que entre en el proyecto después de taken_at no va: para el cambio de verdad, páralo antes de guardarlo."),
    install: t`Copia la carpeta al otro equipo y allí: sh ${basename(target)}/instalar.sh` };
}

/** Lo que un guion de la instalación le dice a una persona: está en el catálogo, y va en el idioma del propietario. */
export const SPOKEN = /(?<=\b(?:falla|paso|echo|printf) |\bcompara "[^"]+" "[^"]+" )(["'])([A-Za-zÁ-ú][^"'\n]*)\1/g;
const script = async (name) => (await readFile(own(name), "utf8")).replaceAll("\r\n", "\n").replace(SPOKEN, (_quoted, mark, text) => `${mark}${toOwner(() => t(text))}${mark}`);

/** Los pasos, las listas y las cuentas de filas, cifrados: dicen cómo se llama y qué tiene el proyecto. */
async function sealPlan(plan, { env, recipient, file }) {
  await stream([sealed(recipient)], file, { env, input: Buffer.concat([...Object.entries(plan).map(([name, content]) => tarEntry(name, Buffer.from(content))), Buffer.alloc(1024)]) });
}

/** Un fichero en formato tar (ustar). Se hace aquí para que nada en claro llegue al disco. */
function tarEntry(name, content) {
  const header = Buffer.alloc(512);
  const octal = (value, at, length) => header.write(value.toString(8).padStart(length - 1, "0"), at);
  header.write(name, 0);
  for (const [value, at, length] of [[0o600, 100, 8], [0, 108, 8], [0, 116, 8], [content.length, 124, 12], [0, 136, 12]]) octal(value, at, length);
  header.write("0", 156);
  header.write("ustar\x0000", 257, "latin1");
  header.fill(" ", 148, 156);
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

const readme = ({ name, stays }, taken) => t`${name}, guardado con Nilo el ${taken.toISOString().slice(0, 16).replace("T", t(" a las "))} UTC.

Para ponerlo en otro equipo hace falta Docker con compose, y la clave de este paquete:

  sh instalar.sh

La pide al empezar. Lo instala en tu carpeta personal, o donde digas con --en CARPETA, y comprueba que cada
fichero y cada tabla llegó igual. No toca nada que ya exista. No hace falta Nilo ni internet.

Esto no viaja:
${stays.map((entry) => `- ${entry}`).join("\n")}
`;

/** Instala `folder` en un Docker vacío y sin red, y lo quita. */
async function rehearse(folder, key, env) {
  const name = `nilo-ensayo-${randomUUID().slice(0, 8)}`;
  const scratch = join(ownerHome(env), "docker", name);
  const started = Date.now();
  const { apparmor, selinux } = await machineDocker(env, { root: true });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  try {
    if ((await ask(["image", "inspect", DOCKER_IMAGE], { env })).code !== 0) {
      const pulled = await ask(["pull", "-q", DOCKER_IMAGE], { env, timeout: 15 * 60_000 });
      if (pulled.code !== 0) return { status: "UNCHECKED", why: t`no se pudo bajar el Docker del ensayo: ${lastLines(pulled.stderr)}` };
    }
    const run = await ask(["run", "-d", "--name", name, "--label", "nilo=ensayo", "--network", "none", ...await rootlessOptions(scratch, { apparmor, selinux }), "-e", "DOCKER_TLS_CERTDIR=",
      "--mount", `type=volume,source=${name},target=/home/rootless/.local/share/docker`, "--mount", `type=bind,source=${folder},target=/paquete,readonly`, DOCKER_IMAGE], { env, timeout: 120_000 });
    if (run.code !== 0) return { status: "UNCHECKED", why: t`no arrancó el Docker del ensayo: ${lastLines(run.stderr)}` };
    const inside = ["exec", "-e", "DOCKER_HOST=unix:///run/user/1000/docker.sock", "-i", name];
    for (const limit = Date.now() + 90_000; (await ask([...inside, "docker", "info"], { env })).code !== 0; await new Promise((done) => { setTimeout(done, 500); })) {
      if (Date.now() > limit) return { status: "UNCHECKED", why: t`no arrancó el Docker del ensayo: ${lastLines((await ask(["logs", "--tail", "5", name], { env })).stderr)}` };
    }
    const { code, stdout, stderr } = await ask([...inside, "sh", "-c", 'umask 077; cat >"$HOME/clave"; exec sh /paquete/instalar.sh --clave "$HOME/clave" --en "$HOME/instalado"'], { env, timeout: REHEARSAL_MS, input: await readFile(key, "utf8") });
    const minutes = Math.max(1, Math.round((Date.now() - started) / 60_000));
    const done = stdout.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    if (code === 0) return { status: "PASS", checked: done, minutes };
    const why = redactSecrets(stderr.trim().slice(-3_000));
    return { status: "FAIL", ...(code === 3 ? { data: t("todos los datos llegaron bien"), why: t`${why}\nEl ensayo no tiene internet: si es por eso, allí puede arrancar.` } : { why }), checked: done.slice(0, code === 3 ? undefined : -1), minutes };
  } finally {
    await ask(["rm", "-f", "-v", name], { env });
    await ask(["volume", "rm", "-f", name], { env });
    await rm(scratch, { recursive: true, force: true });
  }
}

/** `nilo project:rehearse --package CARPETA [--key FICHERO]`: repite el ensayo de un paquete, aquí o en otro equipo. */
export async function rehearsePackage({ folder, key, env = process.env } = {}) {
  if (!folder || !await exists(join(resolve(folder), "plan.age"))) throw failure("MOVE-PACKAGE-MISSING", t("di qué paquete: --package CARPETA, la que hizo nilo project:pack"));
  const secret = resolve(key ?? `${resolve(folder)}.clave`);
  if (!await exists(secret)) throw failure("MOVE-KEY-MISSING", t`no encuentro la clave en ${secret}: di dónde está con --key FICHERO`);
  await buildTool(env);
  return { package: resolve(folder), ...await rehearse(resolve(folder), secret, env) };
}
