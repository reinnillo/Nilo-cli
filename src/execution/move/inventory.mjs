import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitPaths } from "#core/git";
import { scmFor } from "#core/scm";
import { secretFiles } from "#chat/secrets";
import { t } from "#core/texts";

/**
 * De qué está hecho un proyecto en marcha (MU1, 1.8.0): el compose que lo levantó, sus
 * programas, dónde guarda datos y qué no puede viajar. Sale de lo que Docker dice que
 * corre, no del fichero: el compose de la carpeta puede haber cambiado después.
 *
 * Entiende compose, PostgreSQL y ficheros. Lo demás lo nombra en `refused` con lo que hay
 * que hacer, y no se empaqueta nada: una base copiada en marcha puede salir rota y nadie
 * lo sabe hasta arrancarla.
 */

/** Del equipo, no del proyecto: están en cualquiera con Docker. */
const OF_THE_MACHINE = new Set(["/etc/localtime", "/etc/timezone", "/var/run/docker.sock", "/run/docker.sock"]);
/** Bases que se reconocen por su programa cuando sus ficheros no lo dicen. */
const OTHER_BASES = /(?:^|\/)(?:mysql|mariadb|mongo|redis|valkey|elasticsearch|opensearch|clickhouse|cassandra|scylla|influxdb|neo4j|couchdb|mssql|rabbitmq|nats|kafka|minio|meilisearch|typesense|qdrant|weaviate|etcd)\b/i;

export const slashes = (path) => path.split(sep).join("/");
const lines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const label = (box, name) => box.Config.Labels?.[`com.docker.compose.${name}`] ?? null;

/** `root` como la ve Docker: Docker Desktop da las rutas de Windows a su manera. */
const samePath = (left, right) => (process.platform === "win32" ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right));
/** La ruta dentro del proyecto, o null si está fuera. */
function within(root, path) {
  const at = relative(root, path);
  return at === "" ? "." : at.startsWith("..") || isAbsolute(at) ? null : slashes(at);
}

/** Los composes en marcha cuya carpeta es la del proyecto o está dentro. */
async function runningComposes(docker, root) {
  const ids = lines((await docker(["ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project"])).stdout);
  const boxes = ids.length ? JSON.parse((await docker(["inspect", ...ids])).stdout) : [];
  const found = new Map();
  for (const box of boxes) {
    const directory = label(box, "project.working_dir");
    if (label(box, "oneoff") === "True" || !directory || within(root, directory) === null && !samePath(root, directory)) continue;
    const name = label(box, "project");
    found.set(name, [...(found.get(name) ?? []), box]);
  }
  return found;
}

/** Lo que git no guarda bajo `path`. Sin git, todo. */
const kept = async (root, path) => (await gitPaths(root, ["ls-files", "--", path], { optional: true })) ?? [];
const loose = async (root, path) => (await gitPaths(root, ["ls-files", "--others", "--", path], { optional: true })) ?? [];

/**
 * El inventario de `root`. `inspect(sitio)` mira dentro de un volumen o una carpeta y
 * dice qué base hay: `{ postgres, base }`. `leave`, lo que el propietario acepta dejar atrás.
 */
export async function projectInventory(root, { docker, inspect, name: wanted = null, leave = [] }) {
  const running = await runningComposes(docker, root);
  if (!running.size) throw new Error(t("MOVE-NOTHING-RUNNING: Docker no tiene nada de este proyecto levantado con compose. Para guardarlo tiene que estar funcionando en este equipo"));
  if (!wanted && running.size > 1) throw new Error(t`MOVE-CHOOSE: este proyecto levanta varios (${[...running.keys()].join(", ")}): elige uno con --name`);
  const name = wanted ?? [...running.keys()][0];
  const boxes = running.get(name);
  if (!boxes) throw new Error(t`MOVE-NOTHING-RUNNING: ${name} no es de este proyecto; están ${[...running.keys()].join(", ")}`);

  const [first] = boxes;
  const directory = label(first, "project.working_dir");
  const files = label(first, "project.config_files").split(",").map((file) => (isAbsolute(file) ? file : resolve(directory, file)));
  const environments = (label(first, "project.environment_file") ?? "").split(",").filter(Boolean).map((file) => resolve(directory, file));
  const refused = [];
  const left = [];
  const refuse = (what, fix) => refused.push(fix ? `${what}: ${fix}` : what);
  const leaving = (what) => { const yes = leave.some((entry) => entry === what); if (yes) left.push(what); return yes; };
  const here = within(root, directory) ?? ".";
  for (const file of [...files, ...environments]) if (within(root, file) === null) refuse(t`${file} está fuera del proyecto`, t("muévelo dentro y vuelve a levantarlo"));
  if (refused.length) return { name, refused };

  const from = (file) => slashes(relative(directory, file));
  const flags = [...files.flatMap((file) => ["-f", from(file)]), ...environments.flatMap((file) => ["--env-file", from(file)])];
  const read = await docker(["compose", "-p", name, ...flags, "config", "--format", "json"], { cwd: directory });
  if (read.code !== 0) throw new Error(`MOVE-COMPOSE-UNREADABLE: ${read.stderr.split("\n").at(-1).slice(0, 300)}`);
  const config = JSON.parse(read.stdout);
  const services = Object.entries(config.services ?? {});

  const images = new Set();
  for (const [service, { image: named }] of services) {
    const image = named ?? `${name}-${service}`;
    if (image.includes("@sha256:")) { refuse(t`el programa de ${service} está fijado por su huella (${image.split("@")[0]})`, t("dale una etiqueta (nombre:versión)")); continue; }
    const id = (await docker(["image", "inspect", "-f", "{{.Id}}", image])).stdout.trim();
    if (!id) { refuse(t`el programa de ${service} (${image}) no está en este equipo`, t("levántalo una vez")); continue; }
    images.add(image);
    const old = boxes.find((box) => label(box, "service") === service && box.Image !== id);
    if (old) refuse(t`${service} no usa la última versión que hay de su programa`, t("publica antes, para guardar lo que de verdad funciona"));
  }

  // Cada sitio con datos una vez, con los servicios que lo usan.
  const places = new Map();
  for (const [service, { volumes = [] }] of services) {
    for (const { type, source, target } of volumes) {
      if (type === "tmpfs" || (type === "bind" && OF_THE_MACHINE.has(source))) continue;
      if (type !== "volume" && type !== "bind") { refuse(t`${service} guarda algo de un tipo que no conozco (${type})`); continue; }
      if (type === "volume" && !source) { refuse(t`${service} guarda datos sin nombre en ${target}`, t("ponle nombre a ese volumen en el compose, o sus datos se pierden")); continue; }
      const declared = type === "volume" ? config.volumes?.[source] : null;
      const place = type === "volume" ? declared?.name ?? `${name}_${source}` : within(root, source);
      if (place === null) { if (!leaving(source)) refuse(t`${service} usa ${source}, que está fuera del proyecto`, t`si puede faltar en el otro equipo, añade --leave ${source}`); continue; }
      if (declared?.driver_opts || (declared?.driver && declared.driver !== "local")) { if (!leaving(source)) refuse(t`el volumen ${source} guarda sus datos en otro sitio (${declared.driver ?? "local"})`, t`si puede faltar, añade --leave ${source}`); continue; }
      const key = `${type}:${place}`;
      const entry = places.get(key) ?? { type, place, key: source, mount: type === "volume" ? place : resolve(root, place), services: new Set() };
      entry.services.add(service);
      places.set(key, entry);
    }
  }
  for (const [kind, entries] of [[t("secreto"), config.secrets], [t("ajuste"), config.configs]]) for (const [key, value] of Object.entries(entries ?? {})) if (value.file && within(root, value.file) === null) refuse(t`el ${kind} ${key} se lee de ${value.file}, fuera del proyecto`, t("muévelo dentro"));

  const stores = [];
  const [tracked, secrets] = [new Set(await kept(root, ".")), (await secretFiles(root)).map((path) => within(root, path))];
  for (const { type, place, key, mount, services: users } of places.values()) {
    const box = (service) => boxes.find((entry) => label(entry, "service") === service && entry.State.Running);
    const active = [...users].filter(box);
    // Un fichero suelto viaja con los del proyecto; una carpeta que git guarda entera, también.
    const extra = type === "bind" ? await loose(root, place) : null;
    const { directory: isDirectory = true, postgres = false, base = null } = type === "bind" && !existsSync(mount) ? {} : await inspect(mount);
    if (!isDirectory) { tracked.add(place); continue; }
    if (postgres) {
      const service = active.find((id) => box(id).Config.Env.some((value) => value.startsWith("PG_MAJOR=") || value.startsWith("POSTGRES_"))) ?? active[0];
      if (!service) { refuse(t`la base de datos de ${[...users].join(", ")} está parada`, t("enciéndela: se copia preguntándole a ella")); continue; }
      const user = box(service).Config.Env.find((value) => value.startsWith("POSTGRES_USER="))?.slice("POSTGRES_USER=".length) || "postgres";
      stores.push({ kind: "postgres", type, place, key, mount, service, container: box(service).Id, user });
      continue;
    }
    const other = base ?? [...users].map((id) => config.services[id].image).find((image) => OTHER_BASES.test(image ?? ""));
    if (other && active.length) { refuse(t`${place} es de una base que no sé copiar en marcha (${other})`, t`párala un momento (docker compose -p ${name} stop ${active.join(" ")}) y repite; después vuelve a encenderla`); continue; }
    if (type === "bind" && !extra.length) continue;
    stores.push({ kind: "files", type, place, key, mount });
  }
  // Lo de dentro de una carpeta con datos va con ella, y lo de una base, por la base.
  const folders = stores.filter((store) => store.type === "bind").map((store) => store.place);
  const under = (path) => folders.some((folder) => folder === "." || path === folder || path.startsWith(`${folder}/`));
  const plain = [...new Set([...tracked, ...secrets, ...[...files, ...environments].map((file) => within(root, file)),
    ...Object.values({ ...config.secrets, ...config.configs }).map((value) => (value.file ? within(root, value.file) : null))])]
    .filter((path) => path && !under(path) && !path.startsWith(".Nilo/") && existsSync(join(root, path))).sort();

  const networks = Object.values(config.networks ?? {}).filter((network) => network?.external).map((network) => network.name);
  return { name, directory: here, flags, refused, images: [...images].sort(), files: plain, stores: stores.map((store) => ({ ...store, exclude: folders.filter((folder) => folder !== store.place && (store.place === "." || folder.startsWith(`${store.place}/`))) })),
    networks, stays: await staysBehind(root, { config, networks, left, running: [...running.keys()].filter((entry) => entry !== name) }) };
}

/** Lo que el paquete no lleva y el propietario tiene que saber. */
async function staysBehind(root, { config, networks, left, running }) {
  const ports = [...new Set(Object.values(config.services ?? {}).flatMap((service) => (service.ports ?? []).map((port) => port.published)).filter(Boolean))];
  // Los servicios de fuera, por la dirección que hay en sus ajustes; nunca con lo que la acompañe.
  const names = new Set([...Object.keys(config.services ?? {}), "localhost"]);
  const outside = new Set(Object.values(config.services ?? {}).flatMap((service) => Object.values(service.environment ?? {})).flatMap((value) => {
    const host = /^[a-z][a-z+]*:\/\/(?:[^@/]*@)?([a-z\d][a-z\d.-]*\.[a-z]{2,})/i.exec(String(value ?? ""))?.[1];
    return host && !names.has(host) ? [host.toLowerCase()] : [];
  }));
  return [
    t("El dominio: hay que apuntarlo al equipo nuevo, y allí sacar su certificado y poner el servidor web que lo atiende."),
    ...(ports.length ? [t`Los puertos que abre (${ports.join(", ")}) tienen que estar libres allí.`] : []),
    ...(networks.length ? [t`La red ${networks.join(", ")} la comparte con otros programas de este equipo, que no van: allí se crea vacía.`] : []),
    ...(outside.size ? [t`Usa servicios de otros (${[...outside].slice(0, 15).join(", ")}): siguen donde están, y alguno puede pedir que apuntes la dirección nueva.`] : []),
    ...(running.length ? [t`Este proyecto también levanta ${running.join(", ")}: cada uno va en su paquete.`] : []),
    ...left.map((what) => t`Lo que dejaste atrás: ${what}.`),
    t("Las tareas programadas y las cuentas de este equipo, y las sesiones de Claude, Codex y Nilo."),
    ...(scmFor(root).provider === "git" ? [t("El historial de git: allí van los ficheros, no sus versiones.")] : []),
  ];
}
