import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveProject } from "#core/paths";
import { sha256 } from "#core/json";
import { porcelainEntries } from "#core/git";
import { t } from "#core/texts";

/**
 * El inventario de la instalación (X2, 18.0.0): lo que se prueba leyendo el
 * árbol y preguntando a git, sin interpretar manifiestos. Es la primera
 * evidencia de la exploración: `install` lo registra como sonda `inventory`.
 *
 * - Cada repo bajo la raíz (un `.git`, carpeta o fichero), con su rama, lo
 *   modificado y lo no seguido, y su último commit.
 * - Los restos que se prueban por fichero, cada uno con su prueba: un `.Nilo`
 *   que no es el de la instalación, los respaldos `.env.bak`/`.env.prev` (por
 *   nombre y huella, nunca leídos como texto: la huella dice si coinciden con el
 *   `.env` vivo), las copias `dist.prev-*`, las salidas sueltas de agentes
 *   (`response.json` sin seguimiento), la configuración local que su repo no
 *   ignora (`.codex/`, `.mcp.json`) y los adaptadores versionados que deberían
 *   ser locales (`CLAUDE.md`, `AGENTS.md`, `.claude/settings.local.json`).
 */
const INVENTORY_SKIP = new Set(["node_modules", ".next", "__pycache__", ".venv", "venv", "target", "vendor", "coverage"]);
const INVENTORY_MAX_ENTRIES = 20_000;
const ENV_BACKUP = /^\.env(?:\.[\w-]+)?\.(?:bak|prev)$|^\.env\.(?:bak|prev)(?:[.-][\w-]+)?$/;
const LOCAL_CONFIG = new Set([".codex", ".mcp.json"]);
const LOCAL_ADAPTERS = new Set(["CLAUDE.md", "AGENTS.md", ".claude/settings.local.json"]);

function gitIn(directory, args) {
  try {
    return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).replace(/\n$/, "");
  } catch { return null; }
}

async function walkInventory(root) {
  const files = []; const directories = []; const repos = [];
  const queue = [""];
  let seen = 0;
  while (queue.length && seen < INVENTORY_MAX_ENTRIES) {
    const prefix = queue.shift();
    let entries = [];
    try { entries = await readdir(prefix ? join(root, prefix) : root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      seen += 1;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name === ".git") { repos.push(prefix); continue; }
      if (INVENTORY_SKIP.has(entry.name)) continue;
      if (entry.isDirectory()) {
        directories.push(path);
        // El `.Nilo` de la instalación es suyo; uno anidado es un resto, y no se recorre.
        if (entry.name === ".Nilo") continue;
        if (entry.name === "dist" || entry.name === "build") continue;
        queue.push(path);
      } else files.push(path);
    }
  }
  return { files, directories, repos: repos.sort(), truncated: seen >= INVENTORY_MAX_ENTRIES };
}

/** El repo más cercano que contiene una ruta, o null. */
const repoOf = (repos, path) => repos.filter((repo) => repo === "" || path === repo || path.startsWith(`${repo}/`))
  .sort((left, right) => right.length - left.length)[0] ?? null;

const inRepo = (repo, path) => (repo ? path.slice(repo.length + 1) : path);

function repositoryState(root, repo) {
  const directory = repo ? join(root, repo) : root;
  const status = gitIn(directory, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=normal"]);
  const last = gitIn(directory, ["log", "-1", "--format=%H%x09%cI%x09%s"]);
  // Las rutas, enteras (G1, 1.0.24): con tildes o comillas y la nueva de un renombrado.
  const { branch, entries } = porcelainEntries(status);
  const [hash, date, ...subject] = (last ?? "").split("\t");
  return { path: repo || ".", readable: status !== null, branch,
    modified: entries.filter((entry) => entry.status !== "??").map((entry) => entry.path),
    untracked: entries.filter((entry) => entry.status === "??").map((entry) => entry.path),
    last_commit: hash ? { hash, date, subject: subject.join("\t") } : null };
}

const tracked = (root, repo, path) => repo !== null && gitIn(repo ? join(root, repo) : root, ["ls-files", "--error-unmatch", "--", inRepo(repo, path)]) !== null;
const ignored = (root, repo, path) => repo !== null && gitIn(repo ? join(root, repo) : root, ["check-ignore", "-q", "--", inRepo(repo, path)]) !== null;

async function fingerprint(root, path) {
  try { return sha256(await readFile(join(root, path))); } catch { return null; }
}

export async function inventoryProject(project = ".") {
  const root = await resolveProject(project);
  const tree = await walkInventory(root);
  const repositories = tree.repos.map((repo) => repositoryState(root, repo));
  const leftovers = [];
  const leftover = (kind, path, proof, extra = {}) => leftovers.push({ kind, path, proof, ...extra });
  for (const directory of tree.directories) {
    const name = directory.slice(directory.lastIndexOf("/") + 1);
    if (name === ".Nilo" && directory !== ".Nilo") {
      const repo = repoOf(tree.repos, directory);
      leftover("nilo-anidado", directory, repo && repo !== "" ? t`estado de Nilo dentro del repo ${repo}, fuera de la instalación` : t("estado de Nilo anidado, fuera de la instalación"));
    } else if (/^dist\.prev-/.test(name)) leftover("copia-dist", directory, t("copia anterior de una compilación"));
    else if (LOCAL_CONFIG.has(name) && repoOf(tree.repos, directory) !== null && !ignored(root, repoOf(tree.repos, directory), directory)) {
      leftover("config-local-sin-ignorar", directory, t("configuración local de una herramienta que su repo no ignora"));
    }
  }
  for (const path of tree.files) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const repo = repoOf(tree.repos, path);
    if (ENV_BACKUP.test(name)) {
      const live = path.slice(0, path.length - name.length) + ".env";
      const [backup, current] = [await fingerprint(root, path), await fingerprint(root, live)];
      leftover("respaldo-env", path, t("respaldo de un fichero de entorno: tiene secretos"), { sha256: backup, matches_live: current === null ? null : backup === current });
    } else if (name === "response.json" && !tracked(root, repo, path)) leftover("salida-de-agente", path, t("salida suelta sin seguimiento"));
    else if (LOCAL_CONFIG.has(name) && repo !== null && !ignored(root, repo, path)) leftover("config-local-sin-ignorar", path, t("configuración local de una herramienta que su repo no ignora"));
    else if (repo !== null && LOCAL_ADAPTERS.has(inRepo(repo, path)) && tracked(root, repo, path)) {
      leftover("adaptador-versionado", path, t`adaptador de agente versionado en ${repo || t("la raíz")}: debería ser local`);
    }
  }
  return { schema_version: "2.0.0", project: root, method: "inventory", scanned_entries: tree.files.length + tree.directories.length,
    truncated: tree.truncated, repositories, leftovers };
}
