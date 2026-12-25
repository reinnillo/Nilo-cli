import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { t } from "#core/texts";

/**
 * Lo que no tiene vuelta atrás (PX1, 1.8.0): un solo catálogo de órdenes delicadas.
 *
 * Hasta 1.7.5 cada situación tenía su lista: el despliegue pedía permiso, lo
 * desatendido negaba unas cuantas y la sesión con el propietario delante sólo
 * `ssh`, `scp` y `rsync`. De aquí salen ahora las tres. Es una lista corta a
 * propósito: preguntar por todo acaba en aprobar sin leer.
 *
 * Son reglas de texto: evitan un descuido, no a quien quiera saltárselas con un
 * script que haga lo mismo. El muro son los permisos de la cuenta con que corre el
 * agente, y lo que alcanza lo dice `nilo doctor` (`#governance/agent-reach`).
 */

export const DELICATE_CLASSES = Object.freeze({
  get publish() { return t("publica o envía algo en tu nombre"); },
  get data() { return t("cambia o borra datos de una base que no parece local"); },
  get infrastructure() { return t("cambia servicios, permisos o la red de un equipo"); },
  get delete() { return t("borra o reescribe algo que no se recupera"); },
  get secrets() { return t("lee claves de producción"); },
});

/**
 * Las que se reconocen por cómo empiezan: el programa y sus primeras palabras. Las de publicar una
 * release se componen: el paquete no lleva escrita ninguna orden que publique (`#validation/package-verify`).
 */
const ORDERS = Object.freeze({
  publish: ["npm publish", "npm unpublish", "npm deprecate", "npm dist-tag", "pnpm publish", "yarn publish", "yarn npm publish", "bun publish", "twine upload", "poetry publish", "uv publish", "cargo publish", "gem push",
    "dotnet nuget push", "docker push", ...["create", "delete", "edit", "upload"].map((verb) => `gh release ${verb}`), "gh repo create", "gh repo edit", "gh pr merge", "sendmail", "mail"],
  data: ["prisma migrate deploy", "prisma migrate reset", "prisma db push", "supabase db push", "supabase db reset", "knex migrate:latest", "knex migrate:up", "knex migrate:rollback", "alembic upgrade", "alembic downgrade",
    "rails db:migrate", "rails db:drop", "rails db:reset", "rake db:migrate", "rake db:drop", "manage.py migrate", "manage.py flush", "sequelize db:migrate", "typeorm migration:run", "drizzle-kit push", "drizzle-kit migrate",
    "flyway migrate", "flyway clean", "dropdb"],
  infrastructure: ["sudo", "doas", "systemctl start", "systemctl stop", "systemctl restart", "systemctl reload", "systemctl enable", "systemctl disable", "systemctl mask", "service", "ufw", "iptables", "nft", "firewall-cmd", "certbot",
    "visudo", "useradd", "usermod", "userdel", "passwd", "kubectl apply", "kubectl delete", "kubectl scale", "helm install", "helm upgrade", "helm uninstall", "terraform apply", "terraform destroy", "pm2 delete", "pm2 restart",
    "pm2 reload", "pm2 stop", "pm2 kill", "vercel deploy", "netlify deploy", "wrangler deploy", "fly deploy", "cloudflared tunnel", "reboot", "shutdown"],
  delete: ["docker system prune", "docker volume rm", "docker volume prune", "gh repo delete", "aws s3 rb"],
});

/** Las formas de una orden del catálogo como reglas de prefijo, para el proveedor que niega por texto. */
const RUNNERS = Object.freeze({ prisma: "npx", supabase: "npx", knex: "npx", sequelize: "npx", typeorm: "npx", "drizzle-kit": "npx", vercel: "npx", netlify: "npx", wrangler: "npx", "manage.py": "python" });
export const delicatePrefixes = () => Object.values(ORDERS).flat().flatMap((order) => {
  const runner = RUNNERS[order.split(" ")[0]];
  return runner === "python" ? [`python ${order}`, `python3 ${order}`] : runner ? [order, `${runner} ${order}`] : [order];
});

/**
 * Un filtro barato: lo que no lo pasa no puede ser delicado, y el hook que corre en
 * cada orden calla sin arrancar Nilo. Lo que pasa se juzga con `delicateAction`.
 */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const AT_START = "(?:^|[\\s;&|('\"/])";
export const DELICATE_FILTER = [
  ...Object.values(ORDERS).flat().map((order) => { const words = order.split(" ").map(escaped); return `${AT_START}${words.join("\\b[^;&|]*\\s")}(?:\\s|$|['")])`; }),
  `${AT_START}(?:rm|rmdir|rd|del|Remove-Item)\\s[^;&|]*[-/][a-zA-Z-]*[rRsS]`, `${AT_START}git\\s[^;&|]*push\\s`, `${AT_START}find\\s[^;&|]*-delete`, `${AT_START}(?:psql|mysql|mariadb|redis-cli|mongosh)\\s`,
  `${AT_START}docker[\\s-][^;&|]*down\\s[^;&|]*-`, "\\.env\\.(?:production|prod|live)", "\\bid_(?:rsa|ed25519|ecdsa|dsa)\\b", "\\.(?:pem|p12|pfx|key)\\b",
].join("|");

/** Los que corren otro programa: se juzga el que sigue. `sudo` no está: pedir más permisos ya es lo delicado. */
const WRAPPERS = new Set(["env", "command", "nohup", "time", "nice", "npx", "bunx", "pnpx", "uvx", "python", "python3", "py", "node", "exec", "xargs", "bundle", "winpty", "start"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "pwsh", "powershell"]);

/** Las órdenes simples de una línea de shell, cada una como sus palabras; lo que va entre comillas es una sola. */
export function shellOrders(text) {
  const orders = [];
  let words = [];
  let word = null;
  let quote = null;
  const end = () => { if (word !== null) words.push(word); word = null; };
  const close = () => { end(); if (words.length) orders.push(words); words = []; };
  const line = String(text);
  for (let index = 0; index < line.length; index += 1) {
    const letter = line[index];
    if (quote) {
      if (letter === quote) quote = null;
      else if (letter === "\\" && quote === '"' && /["\\$`]/.test(line[index + 1] ?? "")) word += line[index += 1];
      // Una sustitución corre también dentro de comillas dobles.
      else if (quote === '"' && letter === "$" && line[index + 1] === "(") { const depth = closing(line, index + 1); orders.push(...shellOrders(line.slice(index + 2, depth))); word += line.slice(index, depth + 1); index = depth; }
      else word += letter;
    } else if (letter === "'" || letter === '"') { quote = letter; word ??= ""; }
    // En Windows la barra es de las rutas: sólo escapa lo que la shell trataría aparte.
    else if (letter === "\\" && /[\s"'\\;&|()$]/.test(line[index + 1] ?? "")) { index += 1; if (line[index] !== "\n") word = (word ?? "") + line[index]; }
    else if (/[;&|()\n`{}]/.test(letter)) close();
    else if (/\s/.test(letter)) end();
    else if (letter === "#" && word === null) { while (index + 1 < line.length && line[index + 1] !== "\n") index += 1; }
    else word = (word ?? "") + letter;
  }
  close();
  return orders;
}

function closing(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && (depth -= 1) === 0) return index;
  }
  return text.length;
}

const programOf = (word) => basename(String(word).replaceAll("\\", "/")).replace(/\.(exe|cmd|bat)$/i, "");

/** De una orden, el programa que de verdad corre, sus argumentos y las variables que le pone. */
function unwrapped(words) {
  const variables = {};
  let rest = words;
  for (;;) {
    const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(rest[0] ?? "");
    if (assignment) { variables[assignment[1]] = assignment[2]; rest = rest.slice(1); continue; }
    if (!WRAPPERS.has(programOf(rest[0] ?? "")) || rest.length < 2) break;
    const next = rest.findIndex((word, index) => index > 0 && !word.startsWith("-"));
    if (next < 0) break;
    rest = rest.slice(next);
  }
  return { program: programOf(rest[0] ?? ""), args: rest.slice(1), variables };
}

/** Las palabras de una orden sin sus opciones; con y sin contar la que sigue a cada una, que puede ser su valor. */
function plainWords(args) {
  const words = args.filter((word) => !word.startsWith("-"));
  return [words, args.filter((word, index) => !word.startsWith("-") && !(index > 0 && args[index - 1].startsWith("-") && !args[index - 1].includes("=")))];
}

function catalogued({ program, args }) {
  const forms = plainWords(args).map((words) => [program, ...words].join(" "));
  for (const [kind, orders] of Object.entries(ORDERS)) {
    if (orders.some((order) => forms.some((form) => form === order || form.startsWith(`${order} `)))) return kind;
  }
  return null;
}

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0|host\.docker\.internal|[a-z][\w-]*)$/i;
const DATABASE_URL = /\b[a-z][\w+]*:\/\/(?:[^@\s/"']*@)?([^:/?\s"']+)/gi;

/**
 * Si la base a la que va una orden es de este equipo: la que nombra la orden o la que
 * dicen los `.env` de donde corre. Un nombre sin puntos es un servicio de compose. Sin
 * ninguna pista no se da por local. Sólo se mira el servidor, y no se guarda ni se enseña.
 */
function localDatabase({ args, variables }, cwd) {
  const own = [...args, ...Object.values(variables)].join(" ");
  let hosts = [...own.matchAll(DATABASE_URL)].map((match) => match[1]);
  const flag = args.findIndex((word) => word === "-h" || word === "--host");
  if (flag >= 0 && args[flag + 1]) hosts.push(args[flag + 1]);
  hosts.push(...args.flatMap((word) => /^--host=(.+)$/.exec(word)?.[1] ?? []));
  if (!hosts.length) {
    for (const name of [".env.local", ".env", "prisma/.env"]) {
      const path = join(cwd, name);
      if (!existsSync(path)) continue;
      hosts = readFileSync(path, "utf8").split("\n").filter((line) => /^\s*(?:export\s+)?\w*(DATABASE|DB|POSTGRES|MYSQL)\w*\s*=/i.test(line)).flatMap((line) => [...line.matchAll(DATABASE_URL)].map((match) => match[1]));
      if (hosts.length) break;
    }
  }
  return hosts.length > 0 && hosts.every((host) => LOCAL_HOST.test(host));
}

const BACKUPS = /(^|[\\/])\.?(backups?|copias?(-de-seguridad)?|respaldos?|snapshots)([\\/]|$)/i;

/** La ruta real aunque aún no exista entera: en macOS `/tmp` es un enlace. */
function realOf(path) {
  for (let base = path, rest = ""; ; rest = join(basename(base), rest), base = dirname(base)) {
    try { return join(realpathSync(base), rest); } catch (error) { if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code) || dirname(base) === base) return path; }
  }
}

const within = (path, folder) => { const [left, right] = process.platform === "win32" ? [path.toLowerCase(), folder.toLowerCase()] : [path, folder]; return left === right || left.startsWith(right.endsWith(sep) ? right : right + sep); };

/** Una ruta escrita en una orden, como la resolvería la shell; `null` si depende de una variable que aquí no se sabe. */
function written(path, cwd, home) {
  let text = path.replace(/^~(?=$|[\\/])/, home).replace(/^\$\{?HOME\}?(?=$|[\\/])/, home).replace(/^\$\{?(?:TMPDIR|TEMP|TMP)\}?(?=$|[\\/])|^\$env:TEMP(?=$|[\\/])/i, tmpdir());
  if (/[$%]/.test(text)) return null;
  // Git Bash escribe C:\ como /c/.
  if (process.platform === "win32") text = text.replace(/^\/([a-z])(?=\/|$)/i, "$1:/").replace(/^\/tmp(?=\/|$)/, tmpdir().replaceAll("\\", "/"));
  // De un patrón cuenta la carpeta en que busca.
  const glob = text.search(/[*?[]/);
  if (glob >= 0) text = text.slice(0, Math.max(text.lastIndexOf("/", glob), text.lastIndexOf("\\", glob)) + 1) || ".";
  return resolve(isAbsolute(text) ? text : join(cwd, text));
}

/** Un borrado que alcanza lo de fuera del proyecto, o copias. Borrar `dist` o `node_modules` no lo es. */
function deletesOutside({ program, args }, { root, cwd, home }) {
  const recursive = { rm: /^-[a-z]*r|^--recursive$/i, "Remove-Item": /^-r/i, rmdir: /^\/s$/i, rd: /^\/s$/i, del: /^\/s$/i, find: /^-delete$/ }[program];
  if (!recursive || !args.some((word) => recursive.test(word))) return false;
  const targets = program === "find" ? args.slice(0, Math.max(0, args.findIndex((word) => word.startsWith("-")))) : args.filter((word) => !word.startsWith("-") && !(process.platform === "win32" && /^\/[a-z]$/i.test(word) && program !== "rm"));
  const project = realOf(root);
  return targets.some((target) => {
    const path = written(target, cwd, home);
    if (!path) return false;
    const real = realOf(path);
    // Contener el proyecto es estar fuera; la carpeta temporal, no: la temporal entera, sí.
    const temporary = [tmpdir(), "/tmp", "/var/tmp"].map(realOf).some((folder) => real !== folder && within(real, folder));
    if (within(real, project) && (real !== project || program === "find")) return BACKUPS.test(real.slice(project.length));
    return !temporary;
  });
}

const FORCED = /^(--force|--force-with-lease(=.*)?|--mirror|--delete|--prune|-[a-z]*[fd][a-z]*|\+.+|:.+)$/;
const SQL = /\b(drop\s+(table|database|schema)|truncate\s|delete\s+from|alter\s+table|update\s+\w+\s+set)\b/i;
const SQL_PROGRAMS = new Set(["psql", "mysql", "mariadb"]);

/** Los ficheros que guardan claves de producción o llaves privadas. El `.env` de desarrollo no está: se trabaja con él. */
const SECRET_FILE = /(^|[\\/])(\.env\.(production|prod|live)(\.[\w-]+)?|id_(rsa|ed25519|ecdsa|dsa)|[^\\/]+\.(pem|p12|pfx|key))$/i;
const READERS = new Set(["cat", "less", "more", "head", "tail", "grep", "rg", "sed", "awk", "cp", "base64", "xxd", "strings", "type", "Get-Content", "gc", "bat", "nl", "tac"]);
export const isSecretFile = (path) => SECRET_FILE.test(path);
/** Lo mismo para las herramientas de lectura de Claude Code, que se niegan por patrón. */
export const SECRET_READ_RULES = Object.freeze([".env.production", ".env.production.*", ".env.prod", ".env.live", "*.pem", "*.p12", "*.pfx", "id_rsa", "id_ed25519", "id_ecdsa", "sesion.key"].map((name) => `Read(**/${name})`));

const PREVIEW = new Set(["--dry-run", "--help", "-h", "--version"]);

function classify(order, context) {
  const { program, args } = order;
  if (READERS.has(program) && args.some((word) => isSecretFile(word))) return "secrets";
  // Mirar qué haría no hace nada. `-h` es el servidor en los clientes de base de datos.
  if (args.some((word) => PREVIEW.has(word)) && !SQL_PROGRAMS.has(program) && program !== "dropdb") return null;
  if (program === "git") {
    const verb = plainWords(args)[1][0] ?? plainWords(args)[0][0];
    return verb === "push" && args.slice(args.indexOf("push") + 1).some((word) => FORCED.test(word)) ? "delete" : null;
  }
  if (deletesOutside(order, context)) return "delete";
  if (program === "docker" && args.includes("down") && args.some((word) => /^(-v|--volumes)$/.test(word))) return "delete";
  if (program === "find") return null;
  const data = SQL_PROGRAMS.has(program) && args.some((word) => SQL.test(word)) || program === "redis-cli" && args.some((word) => /^flush(all|db)$/i.test(word)) || program === "mongosh" && args.some((word) => /dropDatabase|\.drop\(|deleteMany/.test(word));
  const kind = data ? "data" : catalogued(order);
  // Rails sin entorno es el de desarrollo.
  if (kind === "data" && (localDatabase(order, context.cwd) || /^(rails|rake)$/.test(program) && !/^prod/.test(order.variables.RAILS_ENV ?? "") && !args.some((word) => /RAILS_ENV=prod/.test(word)))) return null;
  return kind;
}

/**
 * Lo delicado de una línea de shell que corre en `cwd`, o `null`: su clase, lo que
 * hace y la orden exacta. Se mira cada orden de la línea, también dentro de
 * `bash -c`, y basta con una.
 */
export function delicateAction(command, { root, cwd = root, home = homedir() }) {
  let folder = cwd;
  for (const words of shellOrders(command)) {
    const order = unwrapped(words);
    if (order.program === "cd" && order.args.length === 1) { folder = written(order.args[0], folder, home) ?? folder; continue; }
    const inline = SHELLS.has(order.program) ? order.args.findIndex((word) => /^-[a-z]*c$|^-Command$/i.test(word)) : -1;
    const inner = inline >= 0 && order.args[inline + 1] ? delicateAction(order.args[inline + 1], { root, cwd: folder, home }) : null;
    const kind = inner ? inner.class : classify(order, { root, cwd: folder, home });
    if (kind) return { class: kind, what: DELICATE_CLASSES[kind], command: String(command).trim() };
  }
  return null;
}
