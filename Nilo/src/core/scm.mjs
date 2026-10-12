import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { blobAt, candidate, changedPaths, git, gitResult, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";
import { commitSnapshot, excludedFromSnapshot, headId, manifestChanges, resolveSnapshot, snapshotBlob, snapshotLineage,
  workingHash, workingManifest } from "#core/snapshot";

/**
 * El control de versiones del proyecto, por un solo sitio (R1, 12.1.0). El flujo
 * (candidato, alcance, congelar, historia, evidencia) no llama a git: pide estas
 * operaciones al proveedor del proyecto. Los identificadores que devuelven
 * (`commit_sha`, `tree_sha`) son opacos: sólo se comparan y se pasan de vuelta.
 */

const lines = (output) => (output ?? "").split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/"));

const repositories = new Set();

/**
 * La configuración dice git: medir sin repositorio no es «no cambió nada». Fuera
 * de uno, cada operación que mide, compara o congela falla diciendo qué pasa y
 * cuál es la salida, en vez del error crudo de git o de un vacío silencioso.
 */
function requireRepository(root) {
  if (repositories.has(root)) return;
  if (git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) !== "true") {
    throw new Error(`SCM-REPOSITORY-MISSING: ${root} no es un repositorio git y su configuración dice scm.provider git. `
      + "Si el proyecto no va a tener repositorio, nilo scm:use none (Nilo mide y congela con instantáneas propias); "
      + "si va a tenerlo, git init.");
  }
  repositories.add(root);
}

function gitProvider(root) {
  const strict = (operation) => (...args) => { requireRepository(root); return operation(...args); };
  return strictOperations(strict, {
    name: "git",
    root,
    /** ¿Hay un repositorio en el que medir? Lo único que se puede preguntar sin él, con `headId` y `log`. */
    available: () => git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) === "true",
    /** La revisión de HEAD, o null si no hay ninguna (sin historia o sin repositorio). */
    headId: () => git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true }) || null,
    /** `{ commit_sha, tree_sha }` de una revisión; falla si no existe. */
    candidate: (revision = "HEAD") => candidate(root, revision),
    /** `[{ status, path }]` entre dos revisiones. */
    changedPaths: (base, head = "HEAD") => changedPaths(root, base, head),
    /**
     * Lo que el árbol de trabajo tiene distinto de `revision`, fichero a fichero:
     * lo trackeado que difiere (también lo borrado) y lo nuevo sin trackear. Sin
     * revisión (un repositorio sin historia) todo lo que hay es nuevo.
     */
    changedSince: (revision) => {
      const tracked = revision ? lines(git(root, ["diff", "--name-only", "--no-renames", revision], { optional: true })) : [];
      return [...new Set([...tracked, ...lines(git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }))])];
    },
    /** El `--stat` de `paths` frente a `base`: lo trackeado y lo nuevo sin trackear. */
    diffStat: (base, paths) => {
      if (!paths.length) return "";
      const tracked = git(root, ["diff", "--stat", ...(base ? [base] : []), "--", ...paths], { optional: true }) ?? "";
      const created = lines(git(root, ["ls-files", "--others", "--exclude-standard", "--", ...paths], { optional: true }))
        .map((path) => ` ${path} | nuevo`);
      return [tracked, ...created].filter(Boolean).join("\n");
    },
    workingTreePaths: () => workingTreePaths(root),
    hashWorkingFile: (path) => hashWorkingFile(root, path),
    isAncestor: (ancestor, descendant) => isAncestor(root, ancestor, descendant),
    blobAt: (revision, path) => blobAt(root, revision, path),
    /** Identidad del contenido de `path` en `revision`, o null si no está. */
    contentId: (revision, path) => git(root, ["rev-parse", `${revision}:${path}`], { optional: true }),
    /** Fecha de una revisión: determinista para la misma revisión. */
    revisionDate: (revision) => git(root, ["show", "-s", "--format=%cI", revision]),
    /** ¿Existe esa revisión? Falla, como las demás, si la raíz no es la de su repositorio. */
    hasRevision: (ref) => git(root, ["cat-file", "-e", `${ref}^{commit}`], { optional: true }) !== null,
    /** Las revisiones de `from` (excluida) a `to`, una línea cada una. */
    log: (from, to) => (git(root, ["log", "--oneline", "--no-decorate", `${from}..${to}`], { optional: true }) ?? "").split("\n").filter(Boolean),
    isIgnored: (path) => git(root, ["check-ignore", "-q", "--", path], { optional: true }) !== null,
    isTracked: (path) => git(root, ["ls-files", "--error-unmatch", "--", path], { optional: true }) !== null,
    /** ¿Se puede congelar algo? Sin identidad de git no hay commit posible. */
    canCommit: () => {
      const identity = gitResult(root, ["var", "GIT_COMMITTER_IDENT"]);
      return identity.exit_code === 0 ? { ok: true } : { ok: false, detail: identity.stderr.trim().split("\n")[0] };
    },
    /**
     * Congela `paths` tal como están, y sólo ellos (`--only`: lo que otro tenga en
     * el índice no entra). Un commit que falla es el rechazo de un hook: sus rutas
     * salen del índice y se devuelve su salida entera.
     */
    commitPaths: async (paths, messages) => {
      git(root, ["add", "--", ...paths]);
      const result = gitResult(root, ["commit", "--only", ...messages.flatMap((message) => ["-m", message]), "--", ...paths]);
      if (result.exit_code === 0) return { ...result, sha: git(root, ["rev-parse", "HEAD"]) };
      git(root, ["reset", "-q", "--", ...paths]);
      return { ...result, sha: null, command: "git commit" };
    },
    branch: () => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    /** Cómo se vuelve `path` a su contenido en `base` (o en HEAD). */
    restoreHint: (path, base = null) => `git checkout ${base ? `${base} ` : ""}-- ${path}`,
    /** Cómo se congela un candidato. */
    freezeHint: "haz commit del candidato dentro del write-set de la unit",
    /** Publica la rama en su upstream, o en el primer remoto. `{ pushed, applicable, error }`. */
    publish: (branch) => {
      const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { optional: true });
      const remote = upstream ? null : lines(git(root, ["remote"], { optional: true }))[0];
      if (!upstream && !remote) return { pushed: false, applicable: true, error: "el repositorio no tiene remoto" };
      try { git(root, upstream ? ["push"] : ["push", "-u", remote, branch]); return { pushed: true, applicable: true, error: null }; }
      catch (error) { return { pushed: false, applicable: true, error: error.message }; }
    },
  });
}

/** Sin repositorio sólo se pregunta si lo hay, la revisión de HEAD (null) y las revisiones entre dos (ninguna). */
const LENIENT = new Set(["name", "root", "available", "headId", "log", "restoreHint"]);

function strictOperations(strict, provider) {
  return Object.fromEntries(Object.entries(provider)
    .map(([key, value]) => [key, LENIENT.has(key) || typeof value !== "function" ? value : strict(value)]));
}

/**
 * Sin git (S2, 12.1.0): las instantáneas de Nilo (`#core/snapshot`) responden a
 * las mismas preguntas. Una revisión es una instantánea (`HEAD`, su id o un
 * prefijo); `commit_sha` es su id y `tree_sha` el sha256 de su manifiesto.
 */
function noneProvider(root) {
  const snapshot = (revision) => {
    const found = resolveSnapshot(root, revision);
    if (!found) {
      throw new Error(`SCM-REVISION-UNKNOWN: ${revision} no es una instantánea de ${root}`
        + (revision === "HEAD" ? " (no tiene instantánea base: nilo scm:use none la crea)" : ""));
    }
    return found;
  };
  const filesAt = (revision) => (revision ? snapshot(revision).files : {});
  const changedSince = (revision) => manifestChanges(filesAt(revision), workingManifest(root)).map((change) => change.path);
  return {
    name: "none",
    root,
    available: () => true,
    headId: () => headId(root),
    candidate: (revision = "HEAD") => {
      const found = snapshot(revision);
      return { commit_sha: found.id, tree_sha: found.tree };
    },
    changedPaths: (base, head = "HEAD") => manifestChanges(snapshot(base).files, snapshot(head).files),
    changedSince,
    diffStat: (base, paths) => {
      const before = filesAt(base);
      return paths.map((path) => {
        const now = workingHash(root, path);
        return ` ${path} | ${!(path in before) ? "nuevo" : now === null ? "borrado" : "cambiado"}`;
      }).join("\n");
    },
    workingTreePaths: () => changedSince(headId(root)),
    hashWorkingFile: (path) => workingHash(root, path),
    isAncestor: (ancestor, descendant) => {
      const older = resolveSnapshot(root, ancestor);
      const newer = resolveSnapshot(root, descendant);
      return Boolean(older && newer) && snapshotLineage(root, newer).lineage.some((entry) => entry.id === older.id);
    },
    blobAt: (revision, path) => snapshotBlob(root, resolveSnapshot(root, revision), path),
    contentId: (revision, path) => resolveSnapshot(root, revision)?.files?.[path] ?? null,
    revisionDate: (revision) => snapshot(revision).created_at,
    hasRevision: (ref) => resolveSnapshot(root, ref) !== null,
    log: (from, to) => {
      const older = resolveSnapshot(root, from);
      const newer = resolveSnapshot(root, to);
      if (!newer) return [];
      return snapshotLineage(root, newer, { until: older?.id ?? null }).lineage
        .map((entry) => `${entry.id.slice(0, 12)} ${entry.message.split("\n")[0]}`);
    },
    isIgnored: (path) => excludedFromSnapshot(root, path),
    isTracked: (path) => Boolean(resolveSnapshot(root, "HEAD")?.files?.[path]),
    canCommit: () => ({ ok: true }),
    commitPaths: async (paths, messages) => {
      const frozen = await commitSnapshot(root, paths, messages.join("\n\n"));
      return { exit_code: 0, stdout: "", stderr: "", sha: frozen.id, command: "nilo scm:commit" };
    },
    branch: () => null,
    restoreHint: (path) => `sin git, Nilo sólo guarda el contenido de lo que congeló: deshaz el cambio de ${path} a mano o desde una copia`,
    freezeHint: "congela el candidato dentro del write-set de la unit con nilo scm:commit --path RUTA --summary TEXTO",
    /** Sin git no hay a dónde publicar: congelar es el cierre. */
    publish: () => ({ pushed: false, error: null, applicable: false }),
  };
}

const PROVIDERS = { git: gitProvider, none: noneProvider };
const configured = new Map();

/**
 * El proveedor que declara `.Nilo/config.json` (`scm.provider`): la única fuente
 * de verdad de qué control de versiones tiene el proyecto. Sin configuración (un
 * directorio que Nilo sólo lee), git, como siempre.
 */
export function scmProviderName(root) {
  const path = join(root, ".Nilo", "config.json");
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return "git";
  const cached = configured.get(path);
  if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.name;
  const name = JSON.parse(readFileSync(path, "utf8")).scm?.provider ?? "git";
  configured.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, name });
  return name;
}

/** El proveedor de control de versiones de `root`. */
export function scmFor(root) {
  const key = String(root);
  const name = scmProviderName(key);
  const provider = PROVIDERS[name];
  if (!provider) throw new Error(`SCM-PROVIDER-INVALID: ${key}/.Nilo/config.json dice scm.provider ${JSON.stringify(name)}; los válidos son ${Object.keys(PROVIDERS).join(", ")}`);
  return provider(key);
}
