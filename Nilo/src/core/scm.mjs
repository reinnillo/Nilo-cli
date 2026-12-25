import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { availableParallelism } from "node:os";
import { projectTree } from "#core/project-boundary";
import { scopedRead } from "#core/read-scope";
import { blobAt, candidate, changedPaths, git, gitAsync, gitPaths, gitResultAsync, headOf, hashWorkingFile, isAncestor, knownRepositoryRoot, workingTreePaths } from "#core/git";
import { assertSnapshotStore, commitSnapshot, excludedFromSnapshot, headId, manifestChanges, resolveSnapshot, snapshotBlob, snapshotDigest, snapshotFiles,
  snapshotEnvironment, snapshotLineage, storedContent, workingHash, workingManifest } from "#core/snapshot";
import { p, t } from "#core/texts";

/**
 * El control de versiones del proyecto, por un solo sitio (R1, 12.1.0). El flujo
 * (candidato, alcance, congelar, historia, evidencia) no llama a git: pide estas
 * operaciones al proveedor del proyecto. Los identificadores que devuelven
 * (`commit_sha`, `tree_sha`) son opacos: sólo se comparan y se pasan de vuelta.
 */

const repositories = new Set();
const AsyncFunction = (async () => {}).constructor;

/**
 * La configuración dice git: medir sin repositorio no es «no cambió nada». Fuera
 * de uno, cada operación que mide, compara o congela falla diciendo qué pasa y
 * cuál es la salida, en vez del error crudo de git o de un vacío silencioso.
 */
function requireRepository(root) {
  if (repositories.has(root)) return;
  if (git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) !== "true") {
    throw new Error(missingRepository(root));
  }
  repositories.add(root);
}

const missingRepository = (root) => t(p`SCM-REPOSITORY-MISSING: ${root} no es un repositorio git y su configuración dice scm.provider git. `,
  "Si el proyecto no va a tener repositorio, nilo scm:use none (Nilo mide y congela con instantáneas propias); ",
  "si va a tenerlo, git init.");

/** La orden que da su primera revisión a un repositorio, también en una carpeta vacía. */
export const FIRST_COMMIT = t('git add -A && git commit --allow-empty -m "Primer commit"');
export const SET_IDENTITY = t('git config user.name "NOMBRE" && git config user.email CORREO');

async function untrackedPaths(root) {
  return gitPaths(root, ["ls-files", "--others", "--exclude-standard"], { optional: true });
}

/**
 * El proveedor git de `root`. `known`: es la raíz de un repo anidado que
 * encontró la topología (N1, 1.0.24), y no se vuelve a verificar con git.
 */
function gitProvider(root, { known = false } = {}) {
  if (known) { repositories.add(root); knownRepositoryRoot(root); }
  // Lo que mide varios repos es una promesa (R1, 1.8.0): sin repositorio se rechaza al esperarla, como cualquier otro fallo suyo.
  const strict = (operation) => (operation instanceof AsyncFunction
    ? async (...args) => { requireRepository(root); return operation(...args); }
    : (...args) => { requireRepository(root); return operation(...args); });
  return strictOperations(strict, {
    name: "git",
    root,
    /** Git guarda su propio almacén: lo que Nilo verifica antes de montar o medir es el suyo, que sin git no hay. */
    verify: async () => {},
    /** ¿Hay un repositorio en el que medir? Lo único que se puede preguntar sin él, con `headId` y `log`. */
    available: () => git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) === "true",
    /** La revisión de HEAD, o null si no hay ninguna (sin historia o sin repositorio). */
    headId: () => headOf(root),
    /**
     * ¿Un repositorio iniciado y sin ninguna revisión (#96)? Su HEAD no apunta a
     * nada que montar. Sin repositorio no lo es: `headId` también da null, pero
     * medir ahí sigue fallando con `SCM-REPOSITORY-MISSING`.
     */
    unborn: async () => await gitAsync(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) === "true"
      && !await gitAsync(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true }),
    /** `{ commit_sha, tree_sha }` de una revisión; falla si no existe. */
    candidate: async (revision = "HEAD") => candidate(root, revision),
    /** `[{ status, path }]` entre dos revisiones. */
    changedPaths: async (base, head = "HEAD") => changedPaths(root, base, head),
    /**
     * Lo que el árbol de trabajo tiene distinto de `revision`, fichero a fichero:
     * lo trackeado que difiere (también lo borrado) y lo nuevo sin trackear. Sin
     * revisión (un repositorio sin historia) todo lo que hay es nuevo.
     */
    changedSince: async (revision) => {
      const tracked = revision ? await gitPaths(root, ["diff", "--name-only", "--no-renames", revision], { optional: true }) : [];
      return [...new Set([...tracked, ...await untrackedPaths(root)])];
    },
    /**
     * Lo que el árbol tiene sin trackear. Git no guarda su historia, así que
     * `changedSince` lo da siempre por nuevo: quien mide una entrega lo compara
     * con lo que había al empezar (R3, 20.1.0).
     */
    untrackedPaths: async () => untrackedPaths(root),
    /** Lo versionado (I1, 21.7.0): lo que el detector de material sensible revisa. Sin repositorio, nada. */
    trackedPaths: async () => gitPaths(root, ["ls-files"], { optional: true }),
    /**
     * Monta `revision` en `directory`, fuera del árbol de trabajo (S1, 20.1.0): un
     * worktree sin rama, que comparte objetos con el repositorio y no lo toca.
     * Lo quita `dematerialize`.
     */
    materialize: async (revision, directory) => { await gitAsync(root, ["worktree", "add", "--detach", "--force", directory, revision]); },
    dematerialize: async (directory) => {
      await gitAsync(root, ["worktree", "remove", "--force", directory], { optional: true });
      rmSync(directory, { recursive: true, force: true });
      await gitAsync(root, ["worktree", "prune"], { optional: true });
    },
    /** Lo instalado que la revisión no guarda: lo que git ignora (dependencias, builds, `.env`), un directorio entero en una línea. */
    environmentPaths: async () => (await gitPaths(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], { optional: true }))
      .map((path) => path.replace(/\/+$/, "")),
    /** El `--stat` de `paths` frente a `base`: lo trackeado y lo nuevo sin trackear. */
    diffStat: async (base, paths) => {
      if (!paths.length) return "";
      const tracked = await gitAsync(root, ["diff", "--stat", ...(base ? [base] : []), "--", ...paths], { optional: true }) ?? "";
      const created = (await gitPaths(root, ["ls-files", "--others", "--exclude-standard", "--", ...paths], { optional: true }))
        .map((path) => t` ${path} | nuevo`);
      return [tracked, ...created].filter(Boolean).join("\n");
    },
    /** Lo sucio del árbol, fichero a fichero (una promesa: varios repos se leen a la vez). */
    workingTreePaths: async () => workingTreePaths(root),
    hashWorkingFile: (path) => hashWorkingFile(root, path),
    isAncestor: async (ancestor, descendant) => isAncestor(root, ancestor, descendant),
    blobAt: (revision, path) => blobAt(root, revision, path),
    /** Identidad del contenido de `path` en `revision`, o null si no está. */
    contentId: (revision, path) => git(root, ["rev-parse", `${revision}:${path}`], { optional: true }),
    /** Fecha de una revisión: determinista para la misma revisión. */
    revisionDate: async (revision) => gitAsync(root, ["show", "-s", "--format=%cI", revision]),
    /** ¿Existe esa revisión? Falla, como las demás, si la raíz no es la de su repositorio. */
    hasRevision: async (ref) => await gitAsync(root, ["cat-file", "-e", `${ref}^{commit}`], { optional: true }) !== null,
    /** Las revisiones de `from` (excluida) a `to`, una línea cada una. */
    log: async (from, to) => (await gitAsync(root, ["log", "--oneline", "--no-decorate", `${from}..${to}`], { optional: true }) ?? "").split("\n").filter(Boolean),
    isIgnored: (path) => git(root, ["check-ignore", "-q", "--", path], { optional: true }) !== null,
    isTracked: (path) => git(root, ["ls-files", "--error-unmatch", "--", path], { optional: true }) !== null,
    /** ¿Se puede congelar algo? Sin identidad de git no hay commit posible. */
    canCommit: async () => {
      const identity = await gitResultAsync(root, ["var", "GIT_COMMITTER_IDENT"]);
      return identity.exit_code === 0 ? { ok: true } : { ok: false, detail: identity.stderr.trim().split("\n")[0] };
    },
    /**
     * Congela `paths` tal como están, y sólo ellos (`--only`: lo que otro tenga en
     * el índice no entra). Un commit que falla es el rechazo de un hook: sus rutas
     * salen del índice y se devuelve su salida entera.
     */
    commitPaths: async (paths, messages) => {
      await gitAsync(root, ["add", "--", ...paths]);
      const result = await gitResultAsync(root, ["commit", "--only", ...messages.flatMap((message) => ["-m", message]), "--", ...paths]);
      if (result.exit_code === 0) return { ...result, sha: await gitAsync(root, ["rev-parse", "HEAD"]) };
      // Sin nada preparado no hubo rechazo: no había qué commitear (FC1, 1.6.1). Se mira antes de vaciar el índice.
      const empty = (await gitResultAsync(root, ["diff", "--cached", "--quiet", "--", ...paths])).exit_code === 0;
      await gitAsync(root, ["reset", "-q", "--", ...paths]);
      return { ...result, sha: null, command: "git commit", ...(empty ? { empty: true } : {}) };
    },
    branch: () => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    /** Cómo se vuelve `path` a su contenido en `base` (o en HEAD). */
    restoreHint: (path, base = null) => `git checkout ${base ? `${base} ` : ""}-- ${path}`,
    /** Cómo se congela un candidato. */
    freezeHint: t("haz commit del candidato dentro del write-set de la unit"),
    /** Publica la rama en su upstream, o en el primer remoto. `{ pushed, applicable, error }`. */
    publish: (branch) => {
      const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { optional: true });
      const remote = upstream ? null : (git(root, ["remote"], { optional: true }) ?? "").split(/\r?\n/).filter(Boolean)[0];
      if (!upstream && !remote) return { pushed: false, applicable: true, error: t("el repositorio no tiene remoto") };
      try { git(root, upstream ? ["push"] : ["push", "-u", remote, branch]); return { pushed: true, applicable: true, error: null }; }
      catch (error) { return { pushed: false, applicable: true, error: error.message }; }
    },
  });
}

/**
 * Sin repositorio sólo se pregunta si lo hay, la revisión de HEAD (null), lo sin
 * trackear que protege la base de un run (nada: sin base no hay qué proteger) y
 * las revisiones entre dos (ninguna).
 */
const LENIENT = new Set(["name", "root", "available", "headId", "unborn", "untrackedPaths", "trackedPaths", "log", "restoreHint", "verify"]);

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
      throw new Error(t`SCM-REVISION-UNKNOWN: ${revision} no es una instantánea de ${root}`
        + (revision === "HEAD" ? t(" (no tiene instantánea base: nilo scm:use none la crea)") : ""));
    }
    return found;
  };
  // Lo guardado se lee con el límite de ahora (#93): sólo `snapshotFiles` y `snapshotDigest` miran `files`.
  const filesAt = (revision) => (revision ? snapshotFiles(root, snapshot(revision)) : {});
  // `persist`: guardar la caché de fechas de esta medida (RD2, 1.6.0); leer, sin más, no escribe.
  const changedSince = async (revision, { persist = false } = {}) => manifestChanges(filesAt(revision), workingManifest(root, { persist })).map((change) => change.path);
  return {
    name: "none",
    root,
    /** Antes de montar, medir un candidato o congelar: `HEAD` y las instantáneas son lo que escribió la CLI (I2, 21.1.0). */
    verify: () => assertSnapshotStore(root),
    available: () => true,
    headId: async () => headId(root),
    /** Sin instantánea base no hay «repo sin historia»: montar o medir falla diciendo cómo crearla. */
    unborn: async () => false,
    candidate: async (revision = "HEAD") => {
      const found = snapshot(revision);
      return { commit_sha: found.id, tree_sha: found.tree };
    },
    changedPaths: async (base, head = "HEAD") => manifestChanges(filesAt(base), filesAt(head)),
    changedSince,
    // La instantánea guarda todo el árbol: nada queda fuera de su base.
    untrackedPaths: async () => [],
    trackedPaths: async () => [],
    /**
     * Escribe en `directory` lo que la instantánea guarda (S1, 20.1.0). La base de
     * un proyecto guarda hashes, no contenido: un fichero cambiado desde entonces
     * y sin congelar no se puede reconstruir, y montar falla nombrándolo. `skip`
     * son las rutas que quien monta va a escribir después.
     */
    materialize: async (revision, directory, { skip = () => false } = {}) => {
      const found = snapshot(revision);
      const missing = [];
      for (const [path, digest] of Object.entries(snapshotFiles(root, found))) {
        if (skip(path)) continue;
        const bytes = storedContent(root, path, digest);
        if (bytes === null) { missing.push(path); continue; }
        mkdirSync(dirname(join(directory, path)), { recursive: true });
        writeFileSync(join(directory, path), bytes);
      }
      if (missing.length) {
        throw new Error(t(p`SCM-REVISION-CONTENT-MISSING: la instantánea ${found.id.slice(0, 12)} no guarda el contenido de `,
          p`${missing.slice(0, 10).join(", ")}${missing.length > 10 ? t` y ${missing.length - 10} más` : ""}: cambió después y nadie lo congeló`));
      }
    },
    dematerialize: async (directory) => rmSync(directory, { recursive: true, force: true }),
    /** Lo instalado que la instantánea no mide: dependencias, builds, cachés y credenciales. */
    environmentPaths: async () => snapshotEnvironment(root),
    diffStat: async (base, paths) => {
      const before = filesAt(base);
      return paths.map((path) => {
        const now = workingHash(root, path);
        return ` ${path} | ${!(path in before) ? t("nuevo") : now === null ? t("borrado") : t("cambiado")}`;
      }).join("\n");
    },
    workingTreePaths: async ({ persist = false } = {}) => changedSince(headId(root), { persist }),
    hashWorkingFile: (path) => workingHash(root, path),
    isAncestor: async (ancestor, descendant) => {
      const older = resolveSnapshot(root, ancestor);
      const newer = resolveSnapshot(root, descendant);
      return Boolean(older && newer) && snapshotLineage(root, newer).lineage.some((entry) => entry.id === older.id);
    },
    blobAt: (revision, path) => snapshotBlob(root, resolveSnapshot(root, revision), path),
    contentId: (revision, path) => snapshotDigest(root, resolveSnapshot(root, revision), path),
    revisionDate: async (revision) => snapshot(revision).created_at,
    hasRevision: async (ref) => resolveSnapshot(root, ref) !== null,
    log: async (from, to) => {
      const older = resolveSnapshot(root, from);
      const newer = resolveSnapshot(root, to);
      if (!newer) return [];
      return snapshotLineage(root, newer, { until: older?.id ?? null }).lineage
        .map((entry) => `${entry.id.slice(0, 12)} ${entry.message.split("\n")[0]}`);
    },
    isIgnored: (path) => excludedFromSnapshot(root, path),
    isTracked: (path) => Boolean(snapshotDigest(root, resolveSnapshot(root, "HEAD"), path)),
    canCommit: async () => ({ ok: true }),
    commitPaths: async (paths, messages) => {
      const frozen = await commitSnapshot(root, paths, messages.join("\n\n"));
      return { exit_code: 0, stdout: "", stderr: "", sha: frozen.id, command: "nilo scm:commit" };
    },
    branch: () => null,
    restoreHint: (path) => t`sin git, Nilo sólo guarda el contenido de lo que congeló: deshaz el cambio de ${path} a mano o desde una copia`,
    freezeHint: t("congela el candidato dentro del write-set de la unit con nilo scm:commit --path RUTA --summary TEXTO"),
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

/** El proveedor del repo de la raíz: el que declara su configuración. */
function rootProvider(root) {
  const name = scmProviderName(root);
  const provider = PROVIDERS[name];
  if (!provider) throw new Error(t`SCM-PROVIDER-INVALID: ${root}/.Nilo/config.json dice scm.provider ${JSON.stringify(name)}; los válidos son ${Object.keys(PROVIDERS).join(", ")}`);
  return provider(root);
}

/**
 * Los repos git anidados bajo `root` (U2, 16.0.0), por su ruta relativa y en
 * orden: cada directorio con `.git` debajo de la raíz, también dentro de otro
 * repo anidado, en el contenido del proyecto (`projectTree`): no en una
 * instalación anidada, que mide la suya.
 */
function nestedRepositories(root) {
  return projectTree(root).repositories;
}

/**
 * Los repos de la instalación de `root` (R1, 1.0.24), la raíz primero: `prefix`
 * es su ruta relativa a ella ("" la raíz) y `path` la absoluta. Es el único
 * sitio que recorre el árbol para buscarlos, y cuesta un recorrido entero: quien
 * hace una operación la calcula una vez y la pasa (`scmFor(root, { repositories })`).
 * No se memoriza para el proceso: la vista y `wake` viven mucho, y los repos
 * cambian entre operaciones.
 */
export function installationRepositories(root) {
  const key = String(root);
  // En un ámbito de lectura (N3, 1.0.24) se recorre una vez; cada llamador recibe su copia.
  return scopedRead(`repositories:${key}`, () => [{ prefix: "", path: key }, ...nestedRepositories(key).map((prefix) => ({ prefix, path: join(key, prefix) }))])
    .map((entry) => ({ ...entry }));
}

/** Los proveedores de la topología: el de la raíz, el que declara su configuración; los anidados, git. */
function repositoriesOf(root, topology) {
  return topology.map(({ prefix, path }) => ({ prefix, provider: prefix ? gitProvider(path, { known: true }) : rootProvider(root) }));
}

/** `operation` sobre cada elemento, a la vez pero sin pasar de los procesadores que hay (N1, 1.0.24), y en su orden. */
async function mapLimited(items, operation, limit = availableParallelism()) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const index = next++; results[index] = await operation(items[index]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Una revisión de varios repos: `repos:` y, por repo con revisión, su ruta
 * (`.` la raíz, codificada para que no lleve `;` ni `@`) y su id. Con un solo
 * repo la revisión es la suya, como siempre.
 */
const COMPOSITE = "repos:";

function decodeComposite(revision) {
  return new Map(revision.slice(COMPOSITE.length).split(";").filter(Boolean).map((entry) => {
    const at = entry.indexOf("@");
    const prefix = decodeURIComponent(entry.slice(0, at));
    return [prefix === "." ? "" : prefix, entry.slice(at + 1)];
  }));
}

/**
 * El control de versiones de la instalación (R1, 16.0.0): el flujo pregunta a
 * uno solo, con rutas relativas a la instalación, y él enruta cada ruta al repo
 * que la contiene (el más profundo) y cada revisión a la de cada repo. Lo que un
 * repo lista y cae en un repo anidado dentro de él no es suyo: lo mide el
 * anidado. Con un solo repo cada operación es la suya y los ids no cambian.
 */
function workspaceProvider(root, repositories) {
  const [own] = repositories;
  const single = repositories.length === 1;
  const deepest = [...repositories].sort((left, right) => right.prefix.length - left.prefix.length);
  const repositoryOf = (path) => deepest.find(({ prefix }) => !prefix || path.startsWith(`${prefix}/`));
  const inner = ({ prefix }, path) => (prefix ? path.slice(prefix.length + 1) : path);
  const outer = ({ prefix }, path) => (prefix ? `${prefix}/${path}` : path);
  const nested = new Set(repositories.filter(({ prefix }) => prefix).flatMap(({ prefix }) => [prefix, `${prefix}/`]));
  const owns = (repository, path) => repositoryOf(path) === repository && !nested.has(path);
  const listed = (repository, paths) => paths.map((path) => outer(repository, path)).filter((path) => owns(repository, path));
  const label = ({ prefix }) => prefix || ".";
  /** La revisión de `repository` dentro de `revision`: la de una compuesta, HEAD en todos, y una suelta es de la raíz. */
  const revisionOf = (revision, repository) => {
    if (typeof revision === "string" && revision.startsWith(COMPOSITE)) return decodeComposite(revision).get(repository.prefix) ?? null;
    return !repository.prefix || revision === "HEAD" ? revision : null;
  };
  /**
   * La revisión de `repository` que existe (#96): la de `revisionOf` (o
   * `fallback` si no tiene), salvo HEAD en un repo sin historia, que no apunta
   * a nada. Una sola regla para el candidato y para montar.
   */
  const presentRevisionOf = async (revision, repository, { fallback = null } = {}) => {
    const id = revisionOf(revision, repository) ?? fallback;
    return id === "HEAD" && await repository.provider.unborn() ? null : id;
  };
  const compose = (ids) => {
    if (single) return ids[0] ?? null;
    const present = repositories.map((repository, index) => [repository.prefix, ids[index]]).filter(([, id]) => id);
    return present.length ? `${COMPOSITE}${present.map(([prefix, id]) => `${encodeURIComponent(prefix || ".")}@${id}`).join(";")}` : null;
  };
  const routed = (path, operation) => {
    const repository = repositoryOf(path);
    return operation(repository, inner(repository, path));
  };
  /** Una operación sobre una revisión y una ruta: sin revisión en ese repo, `fallback`. */
  const routedAt = (revision, path, operation, fallback = null) => routed(path, (repository, local) => {
    const id = revisionOf(revision, repository);
    return single || id ? operation(repository.provider, id, local) : fallback;
  });
  /** `operation` en cada repo, varios a la vez con tope (M1, 1.8.0), y los resultados en el orden de los repos. */
  const each = (operation, among = repositories) => mapLimited(among, operation);
  /** Las rutas que lista `operation` en cada repo, relativas a la instalación y sólo las que son suyas. */
  const listedByEach = async (operation) => (await each(operation)).flatMap((paths, index) => listed(repositories[index], paths));
  /** Los repos por profundidad, los de fuera primero: los de un mismo nivel no están unos dentro de otros. */
  const levels = repositories.reduce((groups, repository) => {
    const depth = repositories.filter(({ prefix }) => prefix !== repository.prefix && (!prefix || repository.prefix.startsWith(`${prefix}/`))).length;
    (groups[depth] ??= []).push(repository);
    return groups;
  }, []);
  /** `paths` por repo, en el orden de los repos y con rutas relativas a cada uno. */
  const grouped = (paths) => repositories
    .map((repository) => [repository, paths.filter((path) => repositoryOf(path) === repository).map((path) => inner(repository, path))])
    .filter(([, local]) => local.length);
  const canCommit = async (paths = null) => {
    const asked = paths ? grouped(paths).map(([found]) => found) : repositories;
    for (const [index, result] of (await each(({ provider }) => provider.canCommit(), asked)).entries()) {
      const repository = asked[index];
      if (!result.ok) return single ? result : { ...result, repository: label(repository), detail: `${label(repository)}: ${result.detail}` };
    }
    return { ok: true };
  };
  return {
    name: own.provider.name,
    root,
    /** Los repos de la instalación: su ruta y su proveedor. */
    repositories: () => repositories.map((repository) => ({ path: label(repository), provider: repository.provider.name })),
    /** La ruta del repo que contiene `path` (`.` la raíz), como la nombra `repositories`. */
    repositoryOf: (path) => label(repositoryOf(path)),
    available: () => own.provider.available(),
    verify: async () => { await each(({ provider }) => provider.verify()); },
    headId: async () => compose(await each(({ provider }) => provider.headId())),
    candidate: async (revision = "HEAD") => {
      if (single) return own.provider.candidate(revision);
      const parts = await each(async (repository) => {
        const id = await presentRevisionOf(revision, repository);
        return id ? repository.provider.candidate(id) : null;
      });
      return { commit_sha: compose(parts.map((part) => part?.commit_sha)), tree_sha: compose(parts.map((part) => part?.tree_sha)) };
    },
    changedPaths: async (base, head = "HEAD") => (await each(async (repository) => {
      const from = revisionOf(base, repository);
      const to = revisionOf(head, repository);
      if (!single && (!from || !to)) return [];
      return (await repository.provider.changedPaths(from, to)).map(({ status, path }) => ({ status, path: outer(repository, path) }))
        .filter(({ path }) => owns(repository, path));
    })).flat(),
    changedSince: async (revision) => listedByEach((repository) => repository.provider.changedSince(revisionOf(revision, repository))),
    untrackedPaths: async () => listedByEach(({ provider }) => provider.untrackedPaths()),
    trackedPaths: async () => listedByEach(({ provider }) => provider.trackedPaths()),
    /**
     * Cada repo en su prefijo, primero los de fuera; se quitan en orden inverso para
     * que el de fuera no borre al anidado. Un repo sin revisión que montar deja su
     * carpeta vacía: no tiene contenido congelado.
     */
    materialize: async (revision, directory, { skip = () => false } = {}) => {
      for (const level of levels) {
        await each(async (repository) => {
          const target = join(directory, repository.prefix);
          const id = await presentRevisionOf(revision, repository, { fallback: "HEAD" });
          if (!id) { mkdirSync(target, { recursive: true }); return; }
          await repository.provider.materialize(id, target, { skip: (path) => skip(outer(repository, path)) });
        }, level);
      }
    },
    dematerialize: async (directory) => {
      for (const level of [...levels].reverse()) await each(({ prefix, provider }) => provider.dematerialize(join(directory, prefix)), level);
    },
    environmentPaths: async () => listedByEach(({ provider }) => provider.environmentPaths()),
    diffStat: async (base, paths) => (await each(async ([repository, local]) => {
      const stat = await repository.provider.diffStat(revisionOf(base, repository), local);
      return stat && repository.prefix ? `${repository.prefix}/:\n${stat}` : stat;
    }, grouped(paths))).filter(Boolean).join("\n"),
    workingTreePaths: async (options = {}) => listedByEach(({ provider }) => provider.workingTreePaths(options)),
    hashWorkingFile: (path) => routed(path, (repository, local) => repository.provider.hashWorkingFile(local)),
    isAncestor: async (ancestor, descendant) => {
      if (single) return own.provider.isAncestor(ancestor, descendant);
      if (typeof ancestor !== "string" || !ancestor) return false;
      return (await each(async (repository) => {
        const older = revisionOf(ancestor, repository);
        const newer = revisionOf(descendant, repository);
        return !older || (Boolean(newer) && await repository.provider.isAncestor(older, newer));
      })).every(Boolean);
    },
    blobAt: (revision, path) => routedAt(revision, path, (provider, id, local) => provider.blobAt(id, local)),
    contentId: (revision, path) => routedAt(revision, path, (provider, id, local) => provider.contentId(id, local)),
    revisionDate: async (revision) => {
      if (single) return own.provider.revisionDate(revision);
      const dates = await each((repository) => revisionOf(revision, repository) && repository.provider.revisionDate(revisionOf(revision, repository)));
      return dates.filter(Boolean).sort().at(-1) ?? null;
    },
    hasRevision: async (ref) => {
      if (single) return own.provider.hasRevision(ref);
      const present = repositories.filter((repository) => revisionOf(ref, repository));
      return present.length > 0 && (await each((repository) => repository.provider.hasRevision(revisionOf(ref, repository)), present)).every(Boolean);
    },
    log: async (from, to) => (await each(async (repository) => {
      const newer = revisionOf(to, repository);
      if (!single && !newer) return [];
      const lines = await repository.provider.log(revisionOf(from, repository), newer);
      return repository.prefix ? lines.map((line) => `${repository.prefix}: ${line}`) : lines;
    })).flat(),
    isIgnored: (path) => routed(path, (repository, local) => repository.provider.isIgnored(local)),
    isTracked: (path) => routed(path, (repository, local) => repository.provider.isTracked(local)),
    /** ¿Se puede congelar? En cada repo de `paths`, o en todos. */
    canCommit,
    /**
     * ¿Se podrá entregar lo que se trabaje aquí (PC1, 1.8.0)? Repositorio, una primera
     * revisión contra la que medir, e identidad para guardar, en ese orden: lo que
     * falta, con la orden que lo arregla. Con `paths`, la identidad se mira sólo en los
     * repos donde se escribe (`["."]`, la raíz). Un repo anidado sin revisiones no lo impide (#96): su
     * carpeta se mide vacía. Es la única pregunta: la hacen quien abre un ciclo, `next`,
     * `init` y `doctor`, en vez de descubrirlo cada uno al fallar la entrega.
     */
    readiness: async (paths = null) => {
      if (own.provider.name === "none") return { ok: true };
      const born = await own.provider.headId();
      if (!born && !own.provider.available()) return { ok: false, code: "SCM-REPOSITORY-MISSING", detail: missingRepository(root).replace(/^[A-Z-]+: |\.$/g, ""), command: "git init" };
      const inRoot = !paths || grouped(paths).some(([repository]) => !repository.prefix);
      if (!born && (single || inRoot)) {
        return { ok: false, code: "SCM-FIRST-COMMIT-MISSING", command: FIRST_COMMIT,
          detail: t("el repositorio aún no tiene ningún commit, y sin él Nilo no puede medir ni guardar lo que se haga. Revisa que .gitignore deje fuera las claves y lo que se genera, y guarda lo que ya hay") };
      }
      const identity = await canCommit(paths);
      return identity.ok ? { ok: true } : { ok: false, code: "SCM-IDENTITY-MISSING", command: SET_IDENTITY, owner_decision: true,
        detail: t`git no sabe con qué nombre y correo guardar los cambios (${identity.detail}). Son los del propietario: pregúntaselos` };
    },
    /**
     * Congela `paths`: un commit por repo, en el orden de los repos, cada uno con
     * su identidad. `commits` dice cuál hizo cada repo. Si uno rechaza, se para
     * ahí: lo ya congelado en los anteriores queda en su historia.
     */
    commitPaths: (paths, messages) => {
      // Con un repo, su operación tal cual: la que falla sin repositorio lo hace al llamarla.
      if (single) return own.provider.commitPaths(paths, messages);
      return (async () => {
        const commits = [];
        for (const [repository, local] of grouped(paths)) {
          const result = await repository.provider.commitPaths(local, messages);
          if (result.exit_code !== 0) return { ...result, sha: null, repository: label(repository), commits };
          commits.push({ repository: label(repository), sha: result.sha, paths: local.map((path) => outer(repository, path)) });
        }
        const shas = new Map(commits.map((commit) => [commit.repository, commit.sha]));
        return { exit_code: 0, stdout: "", stderr: "", sha: compose(repositories.map((repository) => shas.get(label(repository)))), commits };
      })();
    },
    branch: () => own.provider.branch(),
    restoreHint: (path, base = null) => routed(path, (repository, local) => {
      const hint = repository.provider.restoreHint(local, revisionOf(base, repository));
      return repository.prefix ? t`en ${repository.prefix}: ${hint}` : hint;
    }),
    freezeHint: own.provider.freezeHint,
    publish: (branch) => own.provider.publish(branch),
  };
}

/**
 * El control de versiones de la instalación de `root`. `repositories` es su
 * topología ya calculada (`installationRepositories`); sin ella, se calcula.
 */
export function scmFor(root, { repositories = null } = {}) {
  const key = String(root);
  return workspaceProvider(key, repositoriesOf(key, repositories ?? installationRepositories(key)));
}
