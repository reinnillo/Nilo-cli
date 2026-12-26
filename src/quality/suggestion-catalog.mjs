import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { projectTree } from "#core/project-boundary";
import { either, sameText, stored, t, toOwner } from "#core/texts";

/**
 * Lo que un proyecto suele necesitar y su dueño quizá no sabe pedir (SG1, 1.8.0).
 * Cada pieza dice con qué señales conviene, cuándo ya está resuelta y cómo se le
 * pregunta. Las señales salen del árbol, sin modelo; lo que aún no existe lo
 * declara la sesión en la initiative (`signals`), sobre la misma lista cerrada.
 * Aquí no se decide cuándo preguntar ni se guarda nada: eso es de `#work/suggestions`.
 */

export const SIGNALS = toOwner(() => Object.freeze({
  "guarda-datos": t("guarda datos que se perderían"),
  "tiene-usuarios": t("lo usan otras personas"),
  "se-publica": t("se publica para que otros lo usen"),
  "varios-servicios": t("son varios programas que corren a la vez"),
}));
export const SIGNAL_IDS = Object.freeze(Object.keys(SIGNALS));

/** Lo que está mal en unas señales declaradas, o null. */
export const signalsProblem = (signals) => (Array.isArray(signals) && signals.length && signals.every((signal) => SIGNAL_IDS.includes(signal)) && new Set(signals).size === signals.length
  ? null : t`signals es una lista sin repetir de ${SIGNAL_IDS.join(", ")}`);

const ANSWERS = Object.freeze({ accepted: stored("Sí, prepáralo"), already: stored("Ya lo tengo"), declined: stored("Seguir como hoy") });
export const [YES, ALREADY, AS_TODAY] = toOwner(() => Object.values(ANSWERS).map((answer) => t(answer)));
/** Qué contestó el propietario, aunque desde entonces haya cambiado de idioma (LG1, 1.8.1). */
export const answerStatus = (choice) => Object.keys(ANSWERS).find((status) => sameText(choice, ANSWERS[status]));
const elsewhere = (who) => ({ label: ALREADY, description: t`${who} Nilo no vuelve a preguntártelo.` });
const asToday = toOwner(() => ({ label: AS_TODAY, description: t("No cambia nada y Nilo no te lo vuelve a sugerir. Puedes pedirlo cuando quieras.") }));

const DATABASE = /(?<![\w-])(?:pg|postgres|postgresql|pgx|lib\/pq|psycopg[\w-]*|asyncpg|mysql2?|mysqlclient|pymysql|mariadb|mongodb|mongo-driver|mongoose|pymongo|better-sqlite3|sqlite3?|prisma|@prisma\/client|typeorm|sequelize|knex|drizzle-orm|sqlalchemy|django|gorm|sqlx|diesel|firebase(?:-admin)?|@supabase\/supabase-js)(?![\w-])/i;
const DATABASE_IMAGE = /^\s*image:\s*["']?(?:[\w.-]+\/)*(?:postgres|postgis|mysql|mariadb|mongo|mssql)\b/im;
const MANIFEST = /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[\w.-]*\.txt|go\.mod|Cargo\.toml)$/;
const COMPOSE = /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)*\.ya?ml$/;
const HOSTING = /(?:^|\/)(?:vercel\.json|netlify\.toml|fly\.toml|railway\.(?:json|toml)|render\.yaml|Procfile|wrangler\.(?:toml|jsonc?))$/;
const DEPLOY_WORKFLOW = /^\.github\/workflows\/[^/]*(?:deploy|desplieg|publica|production)[^/]*\.ya?ml$/i;
const SCRIPT = /(?:\.(?:sh|ps1|py|ya?ml|service|timer|toml)|(?:^|\/)(?:package\.json|Makefile|Dockerfile[\w.-]*|crontab))$/;
const BACKUP_FILE = /(?:^|\/)(?:backups?|respaldos?|copias?-de-seguridad)[\w.-]*\.(?:sh|ps1|py|m?js|ts|ya?ml|service|timer)$/i;
const BACKUP_TOOL = /\b(?:pg_dump(?:all)?|pg_basebackup|mysqldump|mariadb-dump|mongodump|pgbackrest|wal-g|barman|litestream|restic|borgbackup|borgmatic)\b/;
const STAGING = /(?:^|[/._-])(?:staging|preprod(?:uction|uccion)?|entorno-de-pruebas)(?:[/._-]|$)/i;

const LARGEST = 256 * 1024;
const READ_LIMIT = 200;

/** El árbol del proyecto con lo que las señales leen de él. Cada fichero se lee una vez y sólo si alguien lo pide. */
function projectReader(root, tree) {
  const kept = new Map();
  const text = (path) => {
    if (!kept.has(path)) {
      let content = "";
      try { if (statSync(join(root, path)).size <= LARGEST) content = readFileSync(join(root, path), "utf8"); } catch { /* desapareció o no se puede leer: no dice nada */ }
      kept.set(path, content);
    }
    return kept.get(path);
  };
  /** El primer fichero con esa forma cuyo texto lo dice. */
  const find = (shape, says = null) => tree.files.filter((path) => shape.test(path)).slice(0, READ_LIMIT).find((path) => !says || says(text(path), path)) ?? null;
  return { tree, find };
}

/** Los servicios que declara un compose: las claves con la primera sangría bajo `services:`. */
function composeServices(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^services:\s*(?:#.*)?$/.test(line));
  if (start < 0) return 0;
  let indent = null;
  let count = 0;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const own = line.length - line.trimStart().length;
    if (!own) break;
    indent ??= own;
    if (own === indent && /^\s+[\w."'-]+:/.test(line)) count += 1;
  }
  return count;
}

/** Los nombres de lo que instala un manifiesto: en `package.json`, sus dependencias y no lo que diga su descripción. */
function installed(text, path) {
  if (basename(path) !== "package.json") return text.replace(/^\s*(?:#|\/\/).*$/gm, "");
  try {
    const { dependencies, devDependencies } = JSON.parse(text);
    return Object.keys({ ...dependencies, ...devDependencies }).join("\n");
  } catch { return ""; }
}

/**
 * Las señales del proyecto, cada una con lo que la muestra. `declared` son las
 * de sus initiatives vivas, `[{ signal, initiative }]`; `deploys`, si tiene su
 * despliegue en Nilo, y `docker`, si tiene el suyo propio.
 */
export function readSignals(root, { declared = [], deploys = false, docker = false, tree = projectTree(root) } = {}) {
  const project = projectReader(root, tree);
  const seen = [
    ["guarda-datos", project.find(MANIFEST, (text, path) => DATABASE.test(installed(text, path))) ?? project.find(COMPOSE, (text) => DATABASE_IMAGE.test(text))],
    ["se-publica", deploys ? "config.deploy" : project.find(HOSTING) ?? project.find(DEPLOY_WORKFLOW)],
    ["varios-servicios", project.find(COMPOSE, (text) => composeServices(text) > 1)],
  ].filter(([, evidence]) => evidence);
  return { project, docker, seen: new Map(seen), declared: new Map(declared.map((entry) => [entry.signal, entry.initiative])) };
}

/**
 * El catálogo, en el orden en que se sugiere. `when` son las señales que tienen
 * que verse juntas; `planned`, las que bastan si las declaró quien planifica: lo
 * que se va a construir no deja rastro en el árbol, y declararlo ya es un juicio.
 */
export const SUGGESTIONS = toOwner(() => Object.freeze([
  {
    id: "copias", title: t("Copias de seguridad"), header: t("Copias"),
    when: [["guarda-datos", "se-publica"]], planned: [["guarda-datos"]],
    solved: ({ project }) => project.find(BACKUP_FILE) ?? project.find(SCRIPT, (text) => BACKUP_TOOL.test(text)),
    question: ({ planned }) => t`${either(planned, "Lo que vas a construir guarda datos", "Tu proyecto guarda datos y no encuentro quién los copia")}. Si se borran por error o falla el disco, se pierden. ¿Quieres copias de seguridad automáticas?`,
    options: [
      { label: YES, description: t("Los datos se copian solos a otro sitio y se comprueba que se pueden recuperar. Cuesta un trabajo más y algo de espacio; antes de instalar nada te lo dice.") },
      elsewhere(t("Las hace tu proveedor u otro sistema.")), asToday],
  },
  {
    id: "pruebas", title: t("Un entorno de pruebas aparte"), header: t("Pruebas"),
    when: [["guarda-datos", "se-publica"]], planned: [["se-publica", "guarda-datos"], ["se-publica", "tiene-usuarios"]],
    // Estos alojamientos ya publican cada cambio en una dirección de prueba.
    solved: ({ project }) => project.tree.files.find((path) => STAGING.test(path)) ?? project.find(/(?:^|\/)(?:vercel\.json|netlify\.toml)$/),
    question: ({ planned }) => t`${either(planned, "Lo que vas a construir se publicará para otras personas", "Cada cambio de tu proyecto sale directo a donde lo usan los demás")}. ¿Quieres un sitio aparte, con datos de mentira, donde verlo antes?`,
    options: [
      { label: YES, description: t("Ves cada cambio funcionando antes que nadie, y un fallo no toca los datos de verdad. Cuesta un trabajo más y, según dónde esté, pagar otro sitio pequeño.") },
      elsewhere(t("Ya pruebas en otro sitio antes de publicar.")), asToday],
  },
  {
    id: "docker", title: t("Un Docker sólo para este proyecto"), header: "Docker",
    when: [["varios-servicios"]], planned: [["varios-servicios"], ["guarda-datos"]],
    // Donde está comprobado que aísla (DK1, 1.8.0).
    offered: (platform) => platform === "linux",
    solved: ({ docker }) => (docker ? "docker:status" : null),
    question: ({ planned }) => t`${either(planned, "Lo que vas a construir necesitará", "Tu proyecto necesita")} varios programas a la vez, como una base de datos. ¿Quieres un sitio aparte donde el agente los monte y pruebe sin tocar los de otros proyectos?`,
    options: [
      { label: YES, description: t("El agente construye y prueba por su cuenta, y no puede ver ni parar lo demás de este equipo. Gasta memoria mientras se usa y se apaga solo. Necesita Docker instalado.") },
      elsewhere(t("Ya lo tienes separado de otra forma.")), asToday],
  },
]));

const together = (sets, has) => sets.find((set) => set.every(has)) ?? null;

/** Por qué conviene una pieza, o null: las señales que lo dicen, y si es por lo que se va a construir. */
export function suggestedBy(entry, { seen, declared }) {
  const why = (signal) => ({ signal, means: SIGNALS[signal], ...(seen.has(signal) ? { seen_in: seen.get(signal) } : { declared_by: declared.get(signal) }) });
  const now = together(entry.when, (signal) => seen.has(signal));
  const later = now ? null : together(entry.planned, (signal) => declared.has(signal)) ?? together(entry.when, (signal) => seen.has(signal) || declared.has(signal));
  const signals = now ?? later;
  return signals ? { planned: !now, signals: signals.map(why) } : null;
}

/** La clave de su pregunta en el Human-Gate del proyecto. */
export const suggestionKey = (id) => `suggestion:${id}`;
export const suggestionById = (id) => SUGGESTIONS.find((entry) => entry.id === id) ?? null;

/** Su pregunta. Pedida por el propietario, puede no haber ninguna señal: se pregunta igual. */
export const suggestionQuestion = (entry, because) => ({ key: suggestionKey(entry.id), kind: "decision", header: entry.header, retains: false, needed_before: "work",
  question: entry.question({ planned: Boolean(because?.planned) }), options: entry.options.map((option) => ({ ...option })), recommended: YES });
