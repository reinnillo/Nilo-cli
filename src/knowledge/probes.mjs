import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, underRoot } from "#core/paths";
import { either, t } from "#core/texts";
import { SENSITIVE_NAMES, containsSensitiveMaterial, redactUntrustedText } from "#core/untrusted-text";
import { inventoryProject } from "#knowledge/exploration";
import { askCommandAuthorization, commandAuthorization } from "#execution/authorized-command";
import { AUTHORIZE, PROJECT_GATE } from "#work/human-gate";

/**
 * Las sondas de la exploración (X1, 18.0.0): la verdad es lo que corre, no lo
 * que dicen los ficheros.
 *
 * Hasta 17.0.0 nada consultaba el sistema vivo: el análisis tras `init` leía
 * manifiestos, y un compose desactualizado o una ruta del proxy hacia un puerto
 * que ya ocupa otro servicio pasaban por ciertos. Aquí está el catálogo cerrado
 * de lo que la exploración puede preguntar a una máquina, cada tipo con su
 * consulta fija por plataforma, y el registro de cada corrida como evidencia.
 *
 * El agente elige el tipo y sus parámetros, nunca el comando. Las consultas de
 * sistema son fijas; los programas del proyecto requieren autorización por huella
 * del propietario, que revisa su sólo lectura. Cada parámetro tiene su patrón y
 * viaja aparte, nunca interpolado en un script. Corre en esta máquina: desde
 * 22.0.0 no hay vía por ssh hacia otra (cada una se inspecciona a sí misma).
 *
 * Cada corrida queda en `.Nilo/exploration/probes/` con su id, tipo, host,
 * hora, código de salida y el sha256 de su salida. Lo que se guarda de la
 * salida es un resumen y un extracto, los dos redactados: un secreto se reduce
 * a su huella y nunca se guarda ni se imprime en claro. Una sonda que no se
 * puede correr (sin Docker, sin permisos, sin logs) queda `unavailable` con su
 * motivo, y no prueba nada.
 */

export const PROBE_DIRECTORY = ".Nilo/exploration/probes";
export const PROBE_SCHEMA_VERSION = "1.0.0";
/** Lo que se guarda de la salida en claro, ya redactado: el resto sólo deja su huella. */
export const PROBE_EXCERPT_MAX = 4000;
const LISTED_MAX = 200;
const TIMEOUT_MS = 60_000;

const PATTERNS = Object.freeze({
  path: /^[\w./@:+~-]+$/,
  glob: /^[\w./@:+~*?-]+$/,
  route: /^\/[\w./%~+@:-]*$/,
  name: /^[\w.-]{1,128}$/,
  days: /^\d{1,3}$/,
  url: /^https?:\/\/[\w.-]+(?::\d{1,5})?(?:\/[\w./%~+@:?&=-]*)?$/,
  fields: /^[\w-]+(?:\.[\w-]+)*(?:,[\w-]+(?:\.[\w-]+)*)*$/,
});

const param = (pattern, { required = false, fallback = undefined, description }) => Object.freeze({ pattern, required, fallback, description });

/** Una línea de sección dentro de la salida de una sonda de varios comandos. */
const SECTION = "## ";

/**
 * El catálogo. Cada tipo: qué responde, sus parámetros y, por plataforma, sus
 * comandos (lista de `{ label, argv, optional }`) o `null` si en ella no tiene
 * consulta. `accepts_exit` dice que un código distinto de cero es el resultado
 * (un compose inválido), no que la sonda no pudo correr.
 */
export const PROBE_TYPES = Object.freeze({
  inventory: probeType(t("el inventario de la instalación: cada repo con su estado y su último commit, y los restos que se prueban por fichero"), {}, {
    linux: null, win32: null,
  }, null, { local: async (root) => { const { project: _project, ...inventory } = await inventoryProject(root); return inventory; } }),
  repos: probeType(t("cada repo git bajo una ruta de la máquina, con su estado y su último commit"), {
    path: param(PATTERNS.path, { required: true, description: t("la ruta bajo la que buscar repos") }),
  }, {
    linux: ({ path }) => [sh("repos", REPOS_SCRIPT, path)],
    win32: null,
  }, summarizeRepos),
  containers: probeType(t("los contenedores, también los parados, con sus etiquetas de compose, puertos y montajes"), {}, {
    linux: () => [{ label: "containers", argv: ["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"] }],
    win32: () => [{ label: "containers", argv: ["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"] }],
  }, summarizeContainers),
  processes: probeType(t("los procesos, PM2 y systemd"), {}, {
    linux: () => [{ label: "ps", argv: ["ps", "-eo", "user=,pid=,comm=,args="] },
      { label: "pm2", argv: ["pm2", "jlist"], optional: true },
      { label: "systemd", argv: ["systemctl", "list-units", "--type=service", "--all", "--no-legend", "--plain"], optional: true }],
    win32: () => [{ label: "tasklist", argv: ["tasklist", "/fo", "csv", "/nh"] }],
  }, summarizeProcesses),
  ports: probeType(t("los puertos TCP que escuchan"), {}, {
    linux: () => [{ label: "ss", argv: ["ss", "-ltnH"] }],
    win32: () => [{ label: "netstat", argv: ["netstat", "-ano", "-p", "tcp"] }],
  }, summarizePorts),
  schedules: probeType(t("las tareas programadas: crontab, cron.d y timers de systemd"), {}, {
    linux: () => [{ label: "crontab", argv: ["crontab", "-l"], optional: true },
      { label: "cron.d", argv: ["ls", "-1", "/etc/cron.d"], optional: true },
      { label: "timers", argv: ["systemctl", "list-timers", "--all", "--no-legend", "--plain"], optional: true }],
    win32: () => [{ label: "schtasks", argv: ["schtasks", "/query", "/fo", "csv", "/nh"] }],
  }, summarizeSchedules),
  proxy: probeType(t("el proxy vivo (nginx -T): cada ruta con el puerto al que apunta y si escucha, y su diferencia con la fuente versionada"), {
    source: param(PATTERNS.path, { description: t("la carpeta del repo con la fuente versionada del proxy, relativa a la instalación") }),
  }, {
    linux: () => [{ label: "nginx", argv: ["nginx", "-T"] }, { label: "ss", argv: ["ss", "-ltnH"], optional: true }],
    win32: null,
  }, summarizeProxy),
  traffic: probeType(t("quién pidió una ruta en los access logs: personas, bots y el propio servidor, con estado, referer y la ventana que cubren"), {
    route: param(PATTERNS.route, { required: true, description: t("la ruta pedida, p. ej. /api/old") }),
    days: param(PATTERNS.days, { fallback: "7", description: t("la ventana en días; «muerto» exige 7 o más") }),
    logs: param(PATTERNS.glob, { fallback: "/var/log/nginx/access.log*", description: t("los access logs, con comodines") }),
  }, {
    linux: ({ route, logs }) => [sh("traffic", TRAFFIC_SCRIPT, route, logs)],
    win32: null,
  }, summarizeTraffic),
  schema: probeType(t("el esquema de una base PostgreSQL: columnas, roles y permisos"), {
    database: param(PATTERNS.name, { required: true, description: t("la base") }),
    user: param(PATTERNS.name, { fallback: "postgres", description: t("el usuario con que se consulta") }),
    container: param(PATTERNS.name, { description: t("el contenedor donde corre, si corre en uno") }),
  }, {
    linux: schemaCommands,
    win32: schemaCommands,
  }, summarizeSchema),
  storage: probeType(t("las imágenes, los volúmenes huérfanos y la caché de compilación de Docker"), {}, {
    linux: storageCommands,
    win32: storageCommands,
  }, summarizeStorage),
  compare: probeType(t("si un fichero del repo es el mismo que corre en un contenedor o en la máquina, por sha256"), {
    file: param(PATTERNS.path, { required: true, description: t("el fichero del repo, relativo a la instalación") }),
    target: param(PATTERNS.path, { required: true, description: t("la ruta del fichero vivo") }),
    container: param(PATTERNS.name, { description: t("el contenedor que lo tiene") }),
  }, {
    linux: ({ target, container }) => [{ label: "sha256", argv: container ? ["docker", "exec", container, "sha256sum", target] : ["sha256sum", target] }],
    win32: ({ target, container }) => (container ? [{ label: "sha256", argv: ["docker", "exec", container, "sha256sum", target] }] : null),
  }, summarizeCompare),
  usage: probeType(t("quién usa una ruta o un volumen: montajes de contenedores, ficheros abiertos y procesos"), {
    path: param(PATTERNS.path, { description: t("la ruta") }),
    volume: param(PATTERNS.name, { description: t("el volumen de Docker") }),
  }, {
    linux: ({ path, volume }) => (volume
      ? [{ label: "containers", argv: ["docker", "ps", "-a", "--filter", `volume=${volume}`, "--format", "{{.Names}}"] }]
      : [sh("usage", USAGE_SCRIPT, path)]),
    win32: ({ volume }) => (volume ? [{ label: "containers", argv: ["docker", "ps", "-a", "--filter", `volume=${volume}`, "--format", "{{.Names}}"] }] : null),
  }, summarizeUsage, { requiresOneOf: ["path", "volume"] }),
  definitions: probeType(t("si un fichero compose es válido según su propio validador (docker compose config -q)"), {
    file: param(PATTERNS.path, { required: true, description: t("el fichero compose") }),
  }, {
    linux: ({ file }) => [{ label: "compose", argv: ["docker", "compose", "-f", file, "config", "-q"] }],
    win32: ({ file }) => [{ label: "compose", argv: ["docker", "compose", "-f", file, "config", "-q"] }],
  }, summarizeDefinitions, { acceptsExit: true }),
  http: probeType(t("qué responde una dirección: metadatos y sólo los campos JSON permitidos por URL, sin guardar el cuerpo"), {
    url: param(PATTERNS.url, { required: true, description: t("la dirección") }),
    fields: param(PATTERNS.fields, { description: t("rutas JSON separadas por comas, declaradas en exploration.http_fields para esa URL") }),
  }, {
    linux: (params) => httpCommands(params, "/dev/null"),
    win32: (params) => httpCommands(params, "NUL"),
  }, summarizeHttp, { prepare: prepareHttp, privateOutput: true }),
  pm2env: probeType(t("los nombres de variables de un proceso PM2: presencia y sólo booleanos de flags declarados"), {
    process: param(PATTERNS.name, { required: true, description: t("nombre o id del proceso PM2") }),
  }, {
    linux: () => [{ label: "pm2", argv: ["pm2", "jlist"] }],
    // PM2 se instala como .cmd en Windows: el intérprete sólo recibe esta consulta fija.
    win32: () => [{ label: "pm2", argv: ["cmd.exe", "/d", "/s", "/c", "pm2 jlist"] }],
  }, summarizePm2env, { privateOutput: true }),
  "db-read": probeType(t("el resultado redactado de una consulta declarada y autorizada por su huella"), {
    query: param(PATTERNS.name, { required: true, description: t("nombre de la consulta en exploration.queries; nunca SQL") }),
  }, {}, null, { declared: ({ query }, config) => ({
    entry: Object.hasOwn(config.queries ?? {}, query) ? config.queries[query] : null,
    scope: `probe-db-read-${query}`, configPath: ["exploration", "queries", query],
    question: () => t`¿Autorizas consultar los datos reales para «${redactUntrustedText(config.queries?.[query]?.description ?? query)}» usando la forma de consultar que configuraste para este proyecto?`,
  }) }),
  browser: probeType(t("una página viva con el navegador autorizado del proyecto: captura, consola, peticiones fallidas y accesibilidad"), {
    url: param(PATTERNS.url, { required: true, description: t("URL HTTP(S) de uno de exploration.browser.domains") }),
  }, {}, null, { prepare: prepareBrowser, declared: (_params, config) => ({
    entry: config.browser, scope: "probe-browser", configPath: ["exploration", "browser"], artifacts: true,
    question: () => t("¿Autorizas mirar las páginas de los sitios que declaraste y guardar una captura y sus problemas, con la herramienta de sólo lectura que configuraste para este proyecto?"),
  }) }),
});

export const PROBE_TYPE_IDS = Object.freeze(Object.keys(PROBE_TYPES));

function probeType(purpose, params, platforms, summarize, { acceptsExit = false, requiresOneOf = null, local = null, prepare = null, privateOutput = false, declared = null } = {}) {
  return Object.freeze({ purpose, params: Object.freeze(params), platforms: Object.freeze(platforms), summarize, accepts_exit: acceptsExit,
    requires_one_of: requiresOneOf, local, prepare, private_output: privateOutput, declared });
}

function httpCommands({ url, fields }, discard) {
  return [{ label: "curl", argv: ["curl", "-sS", ...(fields ? [] : ["-o", discard]), "--max-time", "15", "-w", fields ? `\n${CURL_FORMAT}` : CURL_FORMAT, url] }];
}

/** La lista por URL es el borde: se comprueba antes de consultar la red. */
function prepareHttp({ url, fields }, config) {
  if (!fields) return;
  const allowed = Object.hasOwn(config.http_fields ?? {}, url) ? config.http_fields[url] : [];
  for (const path of fields.split(",")) {
    if (!Array.isArray(allowed) || !allowed.includes(path)) throw probeError("PROBE-FIELD-NOT-ALLOWED", t`campo ${path} no permitido para esa URL`);
  }
}

/** Dominios exactos: ni sufijos, ni subdominios implícitos ni credenciales en la URL. */
function prepareBrowser({ url }, config) {
  let parsed;
  try { parsed = new URL(url); } catch { throw probeError("PROBE-URL-NOT-ALLOWED", t("la URL no es válida")); }
  const domains = config.browser?.domains;
  if (parsed.username || parsed.password || !["http:", "https:"].includes(parsed.protocol)
    || !Array.isArray(domains) || !domains.some((domain) => typeof domain === "string" && domain.toLowerCase() === parsed.hostname.toLowerCase())) {
    throw probeError("PROBE-URL-NOT-ALLOWED", t("la URL no pertenece a los dominios declarados en exploration.browser.domains"));
  }
}

/** Un script fijo de sh: los parámetros llegan como `$1`, `$2`…, nunca dentro del texto. */
function sh(label, script, ...args) {
  return { label, argv: ["sh", "-c", script, "nilo-probe", ...args] };
}

const REPOS_SCRIPT = [
  "find \"$1\" -maxdepth 5 -name .git -prune -print 2>/dev/null | while read -r g; do",
  "  d=$(dirname \"$g\"); printf '## %s\\n' \"$d\";",
  "  git -C \"$d\" status --porcelain=v1 -b 2>/dev/null; printf '## last\\n';",
  "  git -C \"$d\" log -1 --format='%H%x09%cI%x09%s' 2>/dev/null;",
  "done",
].join("\n");

// `$2` va sin comillas a propósito: es el patrón de los logs (comodines), y su
// propio patrón de parámetro sólo admite caracteres de ruta.
const TRAFFIC_SCRIPT = [
  "route=\"$1\"; found=0",
  "for f in $2; do [ -f \"$f\" ] || continue; found=1; printf '## first %s\\n' \"$f\"; zcat -f \"$f\" 2>/dev/null | head -n 1; done",
  t("[ \"$found\" = 1 ] || { echo 'no hay access logs que leer' >&2; exit 3; }"),
  "printf '## lines\\n'",
  "for f in $2; do [ -f \"$f\" ] || continue; zcat -f \"$f\" 2>/dev/null | grep -F -- \"$route\"; done | tail -n 50000",
].join("\n");

const USAGE_SCRIPT = [
  "p=\"$1\"; printf '## mounts\\n'",
  "for c in $(docker ps -aq 2>/dev/null); do docker inspect --format '{{.Name}}{{range .Mounts}} {{.Source}}{{end}}' \"$c\" 2>/dev/null; done | grep -F -- \"$p\"",
  "printf '## open\\n'; lsof -nP +D \"$p\" 2>/dev/null | tail -n +2 | head -n 50",
  "printf '## cwd\\n'; ls -l /proc/[0-9]*/cwd 2>/dev/null | grep -F -- \"$p\" | head -n 50",
  "exit 0",
].join("\n");

const CURL_FORMAT = "%{http_code}\\t%{content_type}\\t%{size_download}\\t%{redirect_url}";

const SCHEMA_SQL = [
  "select 'column', table_schema || '.' || table_name, column_name, data_type from information_schema.columns",
  "where table_schema not in ('pg_catalog', 'information_schema')",
  "union all select 'role', rolname, case when rolsuper then 'super' else '' end, case when rolcanlogin then 'login' else '' end",
  "from pg_roles where rolname !~ '^pg_'",
  "union all select 'grant', table_schema || '.' || table_name, grantee, privilege_type from information_schema.role_table_grants",
  "where table_schema not in ('pg_catalog', 'information_schema')",
].join(" ");

function schemaCommands({ database, user, container }) {
  const psql = ["psql", "-U", user, "-d", database, "-At", "-F", "\t", "-c", SCHEMA_SQL];
  return [{ label: "psql", argv: container ? ["docker", "exec", container, ...psql] : psql }];
}

function storageCommands() {
  return [{ label: "images", argv: ["docker", "image", "ls", "--format", "{{json .}}"] },
    { label: "volumes", argv: ["docker", "volume", "ls", "-f", "dangling=true", "--format", "{{json .}}"], optional: true },
    { label: "df", argv: ["docker", "system", "df", "--format", "{{json .}}"], optional: true }];
}

function probeError(code, detail) {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
}

/** Los parámetros de una sonda: sólo los del catálogo, cada uno con su patrón. */
export function probeParams(type, input = {}) {
  const definition = PROBE_TYPES[type];
  if (!definition) throw probeError("PROBE-TYPE-UNKNOWN", t`${JSON.stringify(type ?? null)} no es un tipo de sonda (${PROBE_TYPE_IDS.join(", ")})`);
  const unknown = Object.keys(input).filter((name) => !Object.hasOwn(definition.params, name));
  if (unknown.length) {
    throw probeError("PROBE-PARAM-UNKNOWN", t`${type} no admite ${unknown.join(", ")}; admite ${Object.keys(definition.params).join(", ") || t("ningún parámetro")}`);
  }
  const params = {};
  for (const [name, spec] of Object.entries(definition.params)) {
    const value = input[name] ?? spec.fallback;
    if (value === undefined || value === null || value === "") {
      if (spec.required) throw probeError("PROBE-PARAM-REQUIRED", t`${type} necesita ${name}: ${spec.description}`);
      continue;
    }
    if (typeof value !== "string" || !spec.pattern.test(value) || value.startsWith("-")) {
      throw probeError("PROBE-PARAM-INVALID", t`${name}=${JSON.stringify(value)} no es válido para ${type}: ${spec.description}`);
    }
    params[name] = value;
  }
  if (definition.requires_one_of && !definition.requires_one_of.some((name) => params[name] !== undefined)) {
    throw probeError("PROBE-PARAM-REQUIRED", t`${type} necesita uno de ${definition.requires_one_of.join(t(" o "))}`);
  }
  return params;
}

/** `--param nombre=valor` repetible, como llega del CLI. */
export function parseProbeParams(entries = []) {
  const params = {};
  for (const entry of entries) {
    const at = String(entry).indexOf("=");
    if (at < 1) throw probeError("PROBE-PARAM-INVALID", t`--param es nombre=valor: ${entry}`);
    params[String(entry).slice(0, at)] = String(entry).slice(at + 1);
  }
  return params;
}

/**
 * Una sonda corre en la máquina de Nilo y en ninguna otra (X1, 22.0.0): la vía
 * por ssh (`--host`) se retiró. Cada máquina se inspecciona a sí misma y lo
 * publica en su ficha del hub.
 */
export const PROBE_HOST_RETIRED = t("PROBE-HOST-RETIRED: --host ya no existe: Nilo no trabaja sobre otra máquina por ssh. ",
  "Esa máquina se inspecciona a sí misma: instala Nilo en ella, únela al hub (nilo hub:join --remote URL --project RUTA) y su ficha publica su inventario; ",
  "lo que necesites de ella es una initiative compartida (nilo initiative:share)");

/** Con plazo y sin ventana; sólo los comandos del propietario ya autorizados piden shell. */
export function defaultProbeExecutor(argv, { timeoutMs = TIMEOUT_MS, cwd, env, shell = false } = {}) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true, shell, cwd, env },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") return resolve({ code: null, stdout: "", stderr: "", missing: true });
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: stdout ?? "", stderr: stderr ?? "", missing: false });
      });
  });
}

const firstLine = (text) => redactUntrustedText(String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "").slice(0, 200);

/** Cualquier texto de un resumen, redactado y acotado: la salida de una sonda es de otro. */
function clean(value) {
  if (typeof value === "string") return redactUntrustedText(value).slice(0, 500);
  if (Array.isArray(value)) return value.slice(0, LISTED_MAX).map(clean);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clean(entry)]));
  return value;
}

/** El extracto que se guarda: redactado y, si aun así lleva algo con forma de secreto, ninguno. */
function excerptOf(text) {
  const redacted = redactUntrustedText(text).slice(0, PROBE_EXCERPT_MAX);
  return containsSensitiveMaterial(redacted) ? null : redacted;
}

/**
 * `nilo explore:probe`: corre la consulta fija del tipo en esta máquina y la
 * registra. `executor` y `platform` son para las pruebas.
 */
export async function runProbe({ project = ".", type, params: input = {}, executor = defaultProbeExecutor, platform = process.platform, env = process.env } = {}) {
  const root = await resolveProject(project);
  const params = probeParams(type, input);
  const target = platform === "win32" ? "win32" : "linux";
  const definition = PROBE_TYPES[type];
  const config = (await readJson(harnessPaths(root).config)).exploration ?? {};
  await definition.prepare?.(params, config);
  const started = new Date().toISOString();
  const base = { schema_version: PROBE_SCHEMA_VERSION, id: `${type}-${randomUUID().slice(0, 8)}`, type, host: "local", platform: target, params, started_at: started };
  if (definition.declared) return runDeclaredProbe(root, base, definition.declared(params, config), { executor, env });
  // Lo que se prueba en el proceso (el inventario de la instalación) no corre comandos.
  if (definition.local) {
    const summary = clean(await definition.local(root, params));
    return recordProbe(root, { ...base, status: "ok", reason: null, exit_code: 0, output: JSON.stringify(summary), summary });
  }
  const build = definition.platforms[target];
  const commands = build ? build(params) : null;
  if (!commands) {
    return recordProbe(root, { ...base, status: "unavailable", reason: t`${type} no tiene consulta en ${either(target === "win32", "Windows", "Linux")}`,
      exit_code: null, output: "" });
  }
  const sections = [];
  let primary = null;
  for (const command of commands) {
    const result = await executor(command.argv, { timeoutMs: TIMEOUT_MS });
    if (!primary && !command.optional) primary = { command, result };
    sections.push({ label: command.label, result });
    if (!command.optional && (result.missing || (result.code !== 0 && !definition.accepts_exit))) break;
  }
  const output = sections.map(({ label, result }) => `${SECTION}${label}\n${result.stdout}`).join("\n");
  const failed = primary && (primary.result.missing || (primary.result.code !== 0 && !definition.accepts_exit));
  if (failed) {
    const { command, result } = primary;
    const reason = result.missing ? t`no está ${command.argv[0]} en esta máquina`
      : t`${command.argv[0]} salió con ${result.code}${!definition.private_output && firstLine(result.stderr) ? `: ${firstLine(result.stderr)}` : ""}`;
    return recordProbe(root, { ...base, status: "unavailable", reason, exit_code: result.code, output });
  }
  // El resumen se saca de la salida ya redactada: un secreto partido en varias
  // líneas (una clave privada) sólo se reconoce entero.
  const outputs = Object.fromEntries(sections.map(({ label, result }) => [label, { ...result, stdout: definition.private_output ? result.stdout : redactUntrustedText(result.stdout) }]));
  let summary;
  try { summary = clean(await definition.summarize(outputs, params, { root, config })); }
  catch (error) {
    if (error.code !== "PROBE-OUTPUT-INVALID") throw error;
    return recordProbe(root, { ...base, status: "unavailable", reason: error.message, exit_code: primary?.result.code ?? 0, output, retainExcerpt: false });
  }
  return recordProbe(root, { ...base, status: "ok", reason: null, exit_code: primary?.result.code ?? 0, output, summary, retainExcerpt: !definition.private_output });
}

/** Un solo camino para comandos del propietario: el agente sólo aporta el nombre del catálogo. */
async function runDeclaredProbe(root, base, declaration, { executor, env }) {
  const { entry, scope, configPath } = declaration;
  const command = typeof entry?.command === "string" ? entry.command.trim() : "";
  if (!command) throw probeError("PROBE-NOT-CONFIGURED", t("la sonda necesita un comando declarado en exploration"));
  const authorization = await commandAuthorization(root, { scope, command, configPath });
  if (authorization.status === "denied") throw probeError("PROBE-AUTHORIZATION-DENIED", t("el propietario denegó este comando; no se ejecutó nada"));
  if (authorization.status !== "authorized") {
    const question = await askCommandAuthorization(root, { scope, command, header: () => t("Sonda"),
      question: declaration.question });
    throw probeError("PROBE-AUTHORIZATION-PENDING", t`no se ejecutó nada; autoriza el comando: nilo human-gate:answer --initiative ${PROJECT_GATE} --question ${question.id} --choice "${question.options[0].label}"`);
  }
  const directory = join(harnessPaths(root).exploration, "probes");
  let temporary;
  if (declaration.artifacts) {
    await mkdir(directory, { recursive: true });
    temporary = await mkdtemp(join(directory, ".browser-"));
  }
  try {
    const result = await executor([command], { cwd: root, env: temporary ? { ...env, NILO_PROBE_URL: base.params.url, NILO_PROBE_OUT: temporary } : env,
      shell: true, timeoutMs: TIMEOUT_MS });
    const output = `${result.stdout ?? ""}${result.stderr ? `\n${result.stderr}` : ""}`;
    const record = { ...base, command_sha256: sha256(command), output, exit_code: result.code, retainExcerpt: false };
    if (result.missing || result.code !== 0) return recordProbe(root, { ...record, status: "unavailable", reason: t`el comando de la sonda salió con ${result.code ?? t("programa ausente")}` });
    let summary;
    try { summary = temporary ? await collectBrowserArtifacts(root, base.id, temporary) : { query: base.params.query, output: redactUntrustedText(output).slice(0, PROBE_EXCERPT_MAX) }; }
    catch (error) {
      if (error.code !== "PROBE-ARTIFACT-INVALID") throw error;
      return recordProbe(root, { ...record, status: "unavailable", reason: error.message });
    }
    return recordProbe(root, { ...record, status: "ok", reason: null, summary });
  } finally {
    // El programa puede haber dejado JSON en claro, incluso al fallar: nunca se conserva esa carpeta.
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

const BROWSER_ARTIFACTS = ["screenshot.png", "console.json", "failed-requests.json", "accessibility.json"];

/** Se valida todo antes de guardar: las huellas son del original, los JSON persistidos ya están redactados. */
async function collectBrowserArtifacts(root, id, temporary) {
  const files = [];
  for (const name of BROWSER_ARTIFACTS) {
    const path = join(temporary, name);
    let bytes;
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(t("no es fichero regular"));
      bytes = await readFile(path);
    } catch { throw probeError("PROBE-ARTIFACT-INVALID", t`falta o no se puede leer ${name} como fichero regular`); }
    let saved = bytes; let excerpt = null;
    if (name.endsWith(".json")) {
      let value;
      try { value = JSON.parse(bytes.toString("utf8")); }
      catch { throw probeError("PROBE-ARTIFACT-INVALID", t`${name} no es JSON válido`); }
      saved = Buffer.from(`${JSON.stringify(redactJson(value), null, 2)}\n`);
      excerpt = saved.toString("utf8").slice(0, PROBE_EXCERPT_MAX);
    } else if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
      throw probeError("PROBE-ARTIFACT-INVALID", t`${name} no tiene cabecera PNG`);
    }
    files.push({ name, bytes, saved, excerpt });
  }
  const relative = `${PROBE_DIRECTORY}/${id}`;
  await mkdir(join(root, relative), { recursive: true });
  const artifacts = [];
  for (const { name, bytes, saved, excerpt } of files) {
    await writeFile(join(root, relative, name), saved);
    artifacts.push({ name, path: `${relative}/${name}`, sha256: sha256(bytes), bytes: bytes.length,
      stored_sha256: sha256(saved), ...(excerpt === null ? {} : { excerpt }) });
  }
  return { artifacts };
}

function redactJson(value, key = "") {
  if (Array.isArray(value)) return value.map((entry) => redactJson(entry, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, redactJson(entry, name)]));
  if (sensitiveValue(value, key)) return "[REDACTED]";
  return typeof value === "string" ? redactUntrustedText(value) : value;
}

/**
 * Registra una corrida: la huella de la salida entera, su tamaño y, ya
 * redactados, el resumen y un extracto. La salida en claro no se guarda.
 * La usa también el inventario de la instalación (X2), que corre en el proceso.
 */
export async function recordProbe(root, { output = "", summary = null, retainExcerpt = true, ...probe }) {
  const record = { ...probe, finished_at: new Date().toISOString(), output_sha256: sha256(output), output_bytes: Buffer.byteLength(output, "utf8"),
    summary, excerpt: probe.status === "ok" && retainExcerpt ? excerptOf(output) : null };
  await writeJsonAtomic(join(harnessPaths(root).exploration, "probes", `${record.id}.json`), record);
  return record;
}

export const PROBE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-[0-9a-f]{8}$/;

/** Una corrida registrada, o null si no existe. */
export async function readProbe(root, id) {
  if (typeof id !== "string" || !PROBE_ID.test(id)) return null;
  const path = join(harnessPaths(root).exploration, "probes", `${id}.json`);
  return (await exists(path)) ? readJson(path) : null;
}

/** Las corridas registradas, de la más antigua a la más reciente. */
export async function listProbes(root) {
  const directory = join(harnessPaths(root).exploration, "probes");
  const names = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const probes = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) probes.push(await readJson(join(directory, name)));
  return probes.sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)));
}

/** La última corrida con resultado de un tipo, o null. */
export async function latestProbe(root, type) {
  return (await listProbes(root)).filter((probe) => probe.type === type && probe.status === "ok").at(-1) ?? null;
}

/** El catálogo como lo lee un agente: cada tipo, qué responde, sus parámetros y dónde corre. */
export function probeCatalog() {
  return PROBE_TYPE_IDS.map((type) => {
    const definition = PROBE_TYPES[type];
    return { type, purpose: definition.purpose,
      params: Object.entries(definition.params).map(([name, spec]) => ({ name, required: spec.required, ...(spec.fallback ? { default: spec.fallback } : {}), description: spec.description })),
      platforms: definition.local ? [t("instalación")] : definition.declared ? ["linux", "win32"] : Object.entries(definition.platforms).filter(([, build]) => build).map(([name]) => name) };
  });
}

// ── Resúmenes ────────────────────────────────────────────────────────────

const lines = (text) => String(text ?? "").split(/\r?\n/).filter((line) => line.trim());

/** Las secciones `## nombre` de una salida de script. */
function sectionsOf(text) {
  const found = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.startsWith(SECTION)) found.push({ title: line.slice(SECTION.length).trim(), lines: [] });
    else if (found.length && line.trim()) found.at(-1).lines.push(line);
  }
  return found;
}

function summarizeRepos({ repos }) {
  const found = [];
  for (const section of sectionsOf(repos.stdout)) {
    if (section.title === "last") {
      const [hash, date, ...subject] = (section.lines[0] ?? "").split("\t");
      if (found.length) found.at(-1).last_commit = hash ? { hash, date, subject: subject.join("\t") } : null;
      continue;
    }
    const [branch, ...changes] = section.lines;
    found.push({ path: section.title, branch: branch?.replace(/^## /, "") ?? null,
      modified: changes.filter((line) => !line.startsWith("??")).length, untracked: changes.filter((line) => line.startsWith("??")).length,
      changes: changes.slice(0, 50).map((line) => line.slice(3)), last_commit: null });
  }
  return { repos: found };
}

const jsonLines = (text) => lines(text).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

/** `a=b,c=d` de `docker ps --format json` a un objeto. */
function labelsOf(text) {
  return Object.fromEntries(String(text ?? "").split(",").map((pair) => pair.split("=")).filter(([key]) => key).map(([key, ...value]) => [key.trim(), value.join("=")]));
}

function summarizeContainers({ containers }) {
  return { containers: jsonLines(containers.stdout).map((entry) => {
    const labels = labelsOf(entry.Labels);
    return { name: entry.Names, image: entry.Image, state: entry.State, status: entry.Status, ports: entry.Ports || "",
      mounts: String(entry.Mounts ?? "").split(",").map((mount) => mount.trim()).filter(Boolean),
      compose: labels["com.docker.compose.project"] ? { project: labels["com.docker.compose.project"], service: labels["com.docker.compose.service"] ?? null,
        working_dir: labels["com.docker.compose.project.working_dir"] ?? null, config_files: labels["com.docker.compose.project.config_files"] ?? null } : null };
  }) };
}

function summarizeProcesses({ ps, pm2, systemd, tasklist }) {
  if (tasklist) {
    return { processes: lines(tasklist.stdout).map((line) => line.split("\",\"").map((cell) => cell.replaceAll("\"", "")))
      .map(([name, pid]) => ({ name, pid: Number(pid) })) };
  }
  const processes = lines(ps.stdout).map((line) => {
    const [user, pid, command, ...args] = line.trim().split(/\s+/);
    return { user, pid: Number(pid), command, args: args.join(" ") };
  });
  let managed = [];
  if (pm2 && pm2.code === 0) {
    try { managed = JSON.parse(pm2.stdout).map((app) => ({ name: app.name, status: app.pm2_env?.status ?? null, cwd: app.pm2_env?.pm_cwd ?? null, restarts: app.pm2_env?.restart_time ?? null })); }
    catch { managed = []; }
  }
  const services = systemd && systemd.code === 0 ? lines(systemd.stdout).map((line) => {
    const [unit, load, active, sub] = line.trim().split(/\s+/);
    return { unit, load, active, sub };
  }) : [];
  return { processes, pm2: managed, systemd: services };
}

/** Los puertos TCP que escuchan, de `ss -ltnH` o de `netstat -ano`. */
export function listeningPorts(output, { windows = false } = {}) {
  const ports = new Set();
  for (const line of lines(output)) {
    const columns = line.trim().split(/\s+/);
    const local = windows ? (columns[0] === "TCP" && columns[3] === "LISTENING" ? columns[1] : null) : columns[3];
    const port = Number(String(local ?? "").split(":").at(-1));
    if (Number.isInteger(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((left, right) => left - right);
}

function summarizePorts({ ss, netstat }) {
  return { listening: netstat ? listeningPorts(netstat.stdout, { windows: true }) : listeningPorts(ss.stdout) };
}

function summarizeSchedules({ crontab, "cron.d": cronD, timers, schtasks }) {
  if (schtasks) return { tasks: lines(schtasks.stdout).map((line) => line.split("\",\"")[0].replaceAll("\"", "")) };
  return { crontab: crontab?.code === 0 ? lines(crontab.stdout).filter((line) => !line.trim().startsWith("#")) : [],
    cron_d: cronD?.code === 0 ? lines(cronD.stdout) : [],
    timers: timers?.code === 0 ? lines(timers.stdout).map((line) => line.trim().split(/\s+/).find((cell) => cell.endsWith(".timer")) ?? line.trim()) : [] };
}

/** Los ficheros que imprime `nginx -T`, cada uno con su contenido. */
function nginxFiles(output) {
  const files = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = /^# configuration file (.+):$/.exec(line);
    if (match) files.push({ path: match[1], lines: [] });
    else if (files.length) files.at(-1).lines.push(line);
  }
  return files.map((file) => ({ path: file.path, content: `${file.lines.join("\n").replace(/\n+$/, "")}\n` }));
}

/** El puerto de un destino `proxy_pass`: el suyo, o los de su upstream. */
function targetPorts(target, upstreams) {
  const match = /^https?:\/\/([^/:]+)(?::(\d+))?/.exec(target ?? "");
  if (!match) return [];
  if (match[2]) return [Number(match[2])];
  return upstreams.get(match[1]) ?? [];
}

/** Lo que dice una configuración de nginx: sus servidores y, en cada `location`, a qué apunta. */
export function parseNginx(content) {
  const upstreams = new Map();
  const servers = [];
  // Cada sentencia termina en `;`, abre un bloque con `{` o lo cierra con `}`:
  // una línea puede llevar varias (`location / { proxy_pass …; }`).
  const stack = [];
  const top = (kind) => [...stack].reverse().find((entry) => entry.kind === kind) ?? null;
  const source = String(content ?? "").split(/\r?\n/).map((line) => line.replace(/#.*$/, "")).join("\n");
  let statement = "";
  for (const char of source) {
    if (char !== ";" && char !== "{" && char !== "}") { statement += char; continue; }
    const words = statement.trim().split(/\s+/).filter(Boolean);
    statement = "";
    if (char === "}") { stack.pop(); continue; }
    if (char === "{") {
      const [name, ...args] = words;
      if (name === "upstream") { upstreams.set(args[0], []); stack.push({ kind: "upstream", name: args[0] }); }
      else if (name === "server" && !top("upstream")) { const server = { server_names: [], listen: [], locations: [] }; servers.push(server); stack.push({ kind: "server", server }); }
      else if (name === "location" && top("server")) {
        const location = { path: args.at(-1), proxy_pass: null, ports: [] };
        top("server").server.locations.push(location);
        stack.push({ kind: "location", location });
      } else stack.push({ kind: name ?? "block" });
      continue;
    }
    const [name, ...args] = words;
    const upstream = top("upstream");
    if (name === "server" && upstream && stack.at(-1) === upstream) {
      const port = Number(String(args[0]).split(":").at(-1));
      if (Number.isInteger(port)) upstreams.get(upstream.name).push(port);
    } else if (name === "server_name" && top("server")) top("server").server.server_names.push(...args);
    else if (name === "listen" && top("server")) top("server").server.listen.push(args.join(" "));
    else if (name === "proxy_pass" && top("location")) top("location").location.proxy_pass = args[0];
  }
  for (const entry of servers) for (const route of entry.locations) route.ports = targetPorts(route.proxy_pass, upstreams);
  return servers;
}

async function sourceFiles(root, source) {
  const base = underRoot(root, source);
  const found = [];
  const queue = [""];
  while (queue.length && found.length < 500) {
    const prefix = queue.shift();
    const entries = await readdir(join(base, prefix), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push(relative);
      else found.push({ path: `${source.replace(/\/$/, "")}/${relative}`, name: entry.name, sha256: sha256(await readFile(join(base, relative))) });
    }
  }
  return found;
}

async function summarizeProxy({ nginx, ss }, params, { root }) {
  const files = nginxFiles(nginx.stdout);
  const listening = ss?.code === 0 ? new Set(listeningPorts(ss.stdout)) : null;
  const routes = files.flatMap((file) => parseNginx(file.content).flatMap((server) => server.locations.map((route) => ({
    file: file.path, server_names: server.server_names, location: route.path, proxy_pass: route.proxy_pass, ports: route.ports,
    listening: listening && route.ports.length ? route.ports.every((port) => listening.has(port)) : null }))));
  const live = files.map((file) => ({ path: file.path, name: file.path.split("/").at(-1), sha256: sha256(file.content) }));
  let source = null;
  if (params.source) {
    const versioned = await sourceFiles(root, params.source);
    const byName = new Map(versioned.map((file) => [file.name, file]));
    const liveNames = new Set(live.map((file) => file.name));
    source = { directory: params.source,
      same: live.filter((file) => byName.get(file.name)?.sha256 === file.sha256).map((file) => file.path),
      different: live.filter((file) => byName.has(file.name) && byName.get(file.name).sha256 !== file.sha256).map((file) => ({ live: file.path, source: byName.get(file.name).path })),
      only_live: live.filter((file) => !byName.has(file.name)).map((file) => file.path),
      only_source: versioned.filter((file) => !liveNames.has(file.name)).map((file) => file.path) };
  }
  return { files: live, routes, listening_checked: listening !== null, dead_routes: routes.filter((route) => route.listening === false).length, source };
}

const BOT = /bot|crawl|spider|slurp|curl|wget|python-requests|httpclient|go-http-client|uptime|monitor|headless|scanner|zgrab|masscan|nmap/i;
const SELF = /^(127\.|::1$|localhost$)/;
const LOG_LINE = /^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)")?/;

/** `10/Oct/2026:13:55:36 +0000` de un access log, en milisegundos. */
function logTime(value) {
  const match = /^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{4})$/.exec(value ?? "");
  return match ? Date.parse(`${match[1]} ${match[2]} ${match[3]} ${match[4]} ${match[5]}`) : NaN;
}

/** Una línea de un access log (formato combined), o null. */
export function parseAccessLine(line) {
  const match = LOG_LINE.exec(line ?? "");
  if (!match) return null;
  const [, ip, time, method, path, status, bytes, referer = "", agent = ""] = match;
  const at = logTime(time);
  return { ip, at, method, path, status: Number(status), bytes: bytes === "-" ? 0 : Number(bytes), referer, agent,
    who: SELF.test(ip) ? "self" : BOT.test(agent) ? "bot" : "person" };
}

const DAY = 86_400_000;

function summarizeTraffic({ traffic }, { route, days, logs }, _context, now = Date.now()) {
  const window = Number(days);
  const sections = sectionsOf(traffic.stdout);
  const firsts = sections.filter((section) => section.title.startsWith("first ")).map((section) => parseAccessLine(section.lines[0])?.at).filter(Number.isFinite);
  const from = firsts.length ? Math.min(...firsts) : null;
  const requests = (sections.find((section) => section.title === "lines")?.lines ?? []).map(parseAccessLine)
    .filter((entry) => entry && (entry.path === route || entry.path.startsWith(route.endsWith("/") ? route : `${route}/`) || entry.path.startsWith(`${route}?`)));
  const inWindow = requests.filter((entry) => Number.isFinite(entry.at) && entry.at >= now - window * DAY);
  const count = (who) => inWindow.filter((entry) => entry.who === who).length;
  const statuses = {};
  for (const entry of inWindow) statuses[entry.status] = (statuses[entry.status] ?? 0) + 1;
  const referers = {};
  for (const entry of inWindow.filter((request) => request.who === "person" && request.referer && request.referer !== "-")) referers[entry.referer] = (referers[entry.referer] ?? 0) + 1;
  const at = (entry) => (entry ? new Date(entry.at).toISOString() : null);
  const people = inWindow.filter((entry) => entry.who === "person");
  // Un 200 a un nombre de credencial casi siempre es el fallback HTML: se dan el
  // tamaño de cada respuesta y la sonda http dice el tipo de contenido.
  const credential = route.split("/").some((segment) => SENSITIVE_NAMES.test(segment))
    ? { ok_responses: inWindow.filter((entry) => entry.status === 200).length,
      sizes: [...new Set(inWindow.filter((entry) => entry.status === 200).map((entry) => entry.bytes))].slice(0, 20),
      check: t("mira el tipo de contenido y el tamaño con la sonda http antes de alarmar") }
    : null;
  return { route, logs, window_days: window,
    coverage: { from: from === null ? null : new Date(from).toISOString(), days: from === null ? 0 : Math.floor((now - from) / DAY) },
    requests: inWindow.length, people: count("person"), bots: count("bot"), self: count("self"), statuses,
    first: at(inWindow[0]), last: at(inWindow.at(-1)), last_person: at(people.at(-1)),
    referers: Object.entries(referers).sort((left, right) => right[1] - left[1]).slice(0, 5).map(([referer, times]) => ({ referer, times })),
    ...(credential ? { credential } : {}) };
}

function summarizeSchema({ psql }) {
  const tables = {}; const roles = []; let grants = 0;
  for (const line of lines(psql.stdout)) {
    const [kind, subject, second, third] = line.split("\t");
    if (kind === "column") (tables[subject] ??= []).push(`${second} ${third}`);
    else if (kind === "role") roles.push({ name: subject, superuser: second === "super", login: third === "login" });
    else if (kind === "grant") grants += 1;
  }
  return { tables, roles, grants };
}

function summarizeStorage({ images, volumes, df }) {
  return { images: jsonLines(images.stdout).map((entry) => ({ repository: entry.Repository, tag: entry.Tag, id: entry.ID, size: entry.Size, created: entry.CreatedSince })),
    dangling_volumes: volumes?.code === 0 ? jsonLines(volumes.stdout).map((entry) => entry.Name) : [],
    usage: df?.code === 0 ? jsonLines(df.stdout).map((entry) => ({ type: entry.Type, total: entry.TotalCount, size: entry.Size, reclaimable: entry.Reclaimable })) : [] };
}

async function summarizeCompare({ sha256: live }, { file, target, container }, { root }) {
  const local = await readFile(underRoot(root, file)).then((bytes) => sha256(bytes)).catch(() => null);
  const remote = /^([0-9a-f]{64})\b/.exec(live.stdout.trim())?.[1] ?? null;
  return { file, file_sha256: local, target, ...(container ? { container } : {}), target_sha256: remote, equal: Boolean(local && remote && local === remote) };
}

function summarizeUsage({ usage, containers }, { path, volume }) {
  if (containers) {
    const names = lines(containers.stdout);
    return { volume, containers: names, in_use: names.length > 0 };
  }
  const sections = Object.fromEntries(sectionsOf(usage.stdout).map((section) => [section.title, section.lines]));
  const mounted = (sections.mounts ?? []).map((line) => line.trim().split(/\s+/)[0].replace(/^\//, ""));
  const open = (sections.open ?? []).length;
  const processes = (sections.cwd ?? []).length;
  return { path, containers: mounted, open_files: open, processes, in_use: mounted.length > 0 || open > 0 || processes > 0 };
}

function summarizeDefinitions({ compose }, { file }) {
  return { file, valid: compose.code === 0, problem: compose.code === 0 ? null : firstLine(compose.stderr) || t`salió con ${compose.code}` };
}

function summarizeHttp({ curl }, { url, fields }) {
  const split = fields ? curl.stdout.lastIndexOf("\n") : -1;
  const [status, contentType, size, redirect] = curl.stdout.slice(split + 1).trim().split("\t");
  const summary = { url, status: Number(status), content_type: contentType || null, size: Number(size), redirect: redirect || null };
  if (!fields) return summary;
  const body = parseOutputJson(curl.stdout.slice(0, split));
  const selected = {}; const discarded = []; const missing = [];
  for (const path of fields.split(",")) {
    const value = path.split(".").reduce((entry, key) => entry && typeof entry === "object" && Object.hasOwn(entry, key) ? entry[key] : undefined, body);
    if (value === undefined) missing.push(path);
    else if (sensitiveValue(value, path.split(".").at(-1))) discarded.push(path);
    else Object.defineProperty(selected, path, { value, enumerable: true });
  }
  return { ...summary, fields: selected, discarded, missing };
}

/** Ni mensajes de parseo (pueden citar el cuerpo) ni valores descartados salen al registro. */
function parseOutputJson(text) {
  try { return JSON.parse(text); } catch { throw probeError("PROBE-OUTPUT-INVALID", t("la respuesta no es JSON válido")); }
}

function sensitiveValue(value, key = "") {
  if (value && typeof value === "object") return Object.entries(value).some(([name, entry]) => sensitiveValue(entry, name));
  const text = `${key}=${String(value)}`;
  return containsSensitiveMaterial(text) || redactUntrustedText(text) !== text;
}

function summarizePm2env({ pm2 }, { process }, { config }) {
  const apps = parseOutputJson(pm2.stdout);
  if (!Array.isArray(apps)) throw probeError("PROBE-OUTPUT-INVALID", t("PM2 no devolvió una lista de procesos"));
  const matches = apps.filter((app) => app.name === process || String(app.pm_id) === process);
  if (matches.length !== 1) throw probeError("PROBE-OUTPUT-INVALID", t("el proceso PM2 no existe o su nombre es ambiguo; usa su id"));
  const env = matches[0].pm2_env?.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) throw probeError("PROBE-OUTPUT-INVALID", t("PM2 no devolvió el entorno del proceso"));
  const flags = new Set(Array.isArray(config.flags) ? config.flags : []);
  const boolean = (value) => [true, 1, "1", "true"].includes(value) ? true : [false, 0, "0", "false"].includes(value) ? false : undefined;
  const variables = Object.fromEntries(Object.entries(env).map(([name, value]) => {
    const state = value === "" || value === null || value === undefined ? "unset" : "set";
    const flag = flags.has(name) ? boolean(value) : undefined;
    return [name, { state, ...(flag === undefined ? {} : { value: flag }) }];
  }));
  return { process, variables };
}

/** Para las pruebas: el resumen de tráfico con un instante fijo. */
export const summarizeTrafficAt = (outputs, params, now) => summarizeTraffic(outputs, probeParams("traffic", params), {}, now);
