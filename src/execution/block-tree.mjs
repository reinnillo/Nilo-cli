import { copyFile, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TREE_PREFIX, ownTree } from "#core/owned-command";
import { sha256 } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { scmFor } from "#core/scm";
import { p, t } from "#core/texts";
import { contentFingerprint } from "#work/history";
import { candidateWritePaths, reservedChanges, unitReservation } from "#work/reservations";

/**
 * El árbol donde se juzga un bloque (S1, 20.1.0): HEAD, lo que la reserva de
 * cada unit del bloque tiene distinto de HEAD, y el entorno instalado que la
 * revisión no guarda (dependencias, builds, `.env`), enlazado y no copiado.
 *
 * Las reservas de las units vivas son disjuntas, pero la aceptación y la suite
 * corrían en el árbol de trabajo, que también tiene lo que otras units llevan a
 * medias: un test con error de lint de una unit de otro bloque reprobaba la
 * aceptación de éste. Aquí lo ajeno sin commitear no está.
 *
 * Si el árbol no se puede montar, el bloque no se juzga y el error lo dice: el
 * árbol compartido es el camino que da veredictos sobre trabajo ajeno.
 */

/** Lo que la instalación tiene y no es del proyecto: el estado de Nilo no se enlaza en un árbol que no es una instalación. */
const HARNESS_STATE = ".Nilo";

/**
 * Las carpetas de `.Nilo/runtime/` que nombran `commands` (JU1, 1.8.4): una aceptación puede llamar a un guion que quien
 * planifica dejó ahí, y git no lo guarda. Sin él la prueba no corre, y no es culpa de nadie que lo entregara.
 */
const namedState = (commands) => [...new Set(commands.flatMap((command) => [...String(command).replaceAll("\\", "/").matchAll(/(?:^|[\s"'=])(?:\.\/)?(\.Nilo\/runtime\/[\w.-]+)\//g)].map((match) => match[1])))];

/** Lo que cada unit del bloque tiene distinto de HEAD en su reserva, sin commitear. */
async function blockChanges(root, units) {
  const paths = new Set();
  for (const { unit, run } of units) {
    const reservation = await unitReservation(root, unit, candidateWritePaths(run));
    for (const path of (await reservedChanges(root, reservation)).paths) paths.add(path);
  }
  return [...paths].sort();
}

/**
 * La evidencia visual es salida de la aceptación, no entorno instalado. Si su
 * carpeta ignorada se enlazara, dos árboles escribirían en las mismas capturas.
 * Cuando comparte un padre ignorado con insumos de build se desciende sólo por
 * ese padre: el resto del entorno conserva sus enlaces, como antes.
 */
async function placeEnvironment(root, tree, entry, outputs, links) {
  const file = entry.replaceAll("\\", "/").replace(/\/+$/, "");
  if (outputs.some((output) => file === output || file.startsWith(`${output}/`))) return;
  const source = join(root, file);
  const target = join(tree, file);
  if (outputs.some((output) => output.startsWith(`${file}/`)) && (await stat(source)).isDirectory()) {
    await mkdir(target, { recursive: true });
    for (const name of (await readdir(source)).sort()) await placeEnvironment(root, tree, `${file}/${name}`, outputs, links);
    return;
  }
  if (await exists(target)) return;
  await mkdir(dirname(target), { recursive: true });
  if ((await stat(source)).isDirectory()) {
    // `junction` en Windows no pide privilegios; en el resto se ignora el tipo.
    await symlink(source, target, "junction");
    links.push(target);
  } else await copyFile(source, target);
}

/**
 * Un árbol aislado en `revision` con lo que `fill(path)` ponga encima y el
 * entorno instalado. `skip` dice qué ficheros de la revisión se van a
 * reemplazar. `release` quita primero cada enlace (nunca lo enlazado) y después
 * el árbol; si montarlo falla, se quita solo. Antes corre lo que quien lo usa deje en
 * `closing`. `environment: false`: sólo lo que se guarda, sin nada de lo instalado.
 * `inside`: dentro de `.Nilo/`, para quien sólo alcanza la carpeta del proyecto.
 * `commands`: los que van a correr en él, por lo que nombran del estado de Nilo.
 */
async function mountTree(root, { revision, skip = () => false, fill, outputs = [], environment = true, inside = false, commands = [] }) {
  const scm = scmFor(root);
  const nest = inside ? harnessPaths(root).runtime : tmpdir();
  await mkdir(nest, { recursive: true });
  const parent = await mkdtemp(join(nest, TREE_PREFIX));
  const closing = [];
  const path = join(parent, "tree");
  const links = [];
  // Si Nilo muere con el árbol montado, no queda: lo quita su señal o la siguiente orden (RC1, 1.8.0).
  const release = await ownTree({ root, tree: parent, release: async () => {
    for (const close of closing) await close();
    // Un enlace se quita como enlace: borrar el árbol con él dentro podría seguirlo hasta el proyecto.
    for (const link of links.reverse()) await rm(link, { force: true });
    if (await exists(path)) await scm.dematerialize(path);
    await rm(parent, { recursive: true, force: true });
  } });
  try {
    await scm.materialize(revision, path, { skip });
    await fill(path);
    for (const entry of (environment ? await scm.environmentPaths() : []).filter((file) => file.split("/")[0] !== HARNESS_STATE)) {
      await placeEnvironment(root, path, entry, outputs, links);
    }
    for (const entry of namedState(commands)) if (await exists(join(root, entry))) await placeEnvironment(root, path, entry, outputs, links);
    return { path, release, closing };
  } catch (error) {
    await release();
    throw error;
  }
}

/** Qué se prueba en un árbol montado: la revisión y el contenido de lo que lleva encima. Igual huella, igual prueba (JU2, 1.8.4). */
export async function testedIn({ path, base, changes }) {
  return sha256({ base, files: await contentFingerprint(path, changes) });
}

/** Pone en `tree` lo que `root` tiene en `files`; lo que no existe, se quita. */
async function copyFrom(root, tree, files) {
  for (const file of files) {
    const target = join(tree, file);
    if (await exists(join(root, file))) {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(root, file), target);
    } else await rm(target, { force: true });
  }
}

/**
 * Monta el árbol de `block` con sus `units` (`[{ unit, run }]`). Devuelve su
 * ruta, la revisión de la que parte (`base`), lo que cambió y `release`.
 */
export async function mountBlockTree(root, { block, units, environment = true, inside = false, commands = [] }) {
  const scm = scmFor(root);
  // Lo que se monta es lo que congeló la CLI (I2, 21.1.0): un almacén cambiado por fuera no llega a juzgarse.
  await scm.verify();
  try {
    const own = await blockChanges(root, units);
    const replaced = new Set(own);
    const base = await scm.headId();
    const outputs = units.map(({ run }) => run?.unit?.acceptance?.visual_evidence).filter(Boolean);
    const tree = await mountTree(root, { revision: "HEAD", skip: (file) => replaced.has(file), fill: (path) => copyFrom(root, path, own), outputs, environment, inside,
      commands: [...commands, ...units.map(({ run }) => run?.unit?.acceptance?.test_command).filter(Boolean)] });
    return { ...tree, base, changes: own };
  } catch (error) {
    throw new Error(t(p`BLOCK-TREE-UNAVAILABLE: no se pudo montar el árbol aislado del bloque ${block} (HEAD más lo reservado por sus `,
      p`units): ${error.message}. El bloque no se juzga sobre el árbol compartido, que mezcla el trabajo a medias de otras units`));
  }
}

/** Lo que git guardaría ahora: HEAD más lo cambiado y lo nuevo que no ignora (CM1, 1.8.0), sin nada de lo instalado. */
export async function mountSavedTree(root, { inside = false } = {}) {
  const changes = await scmFor(root).workingTreePaths();
  const replaced = new Set(changes);
  return { ...await mountTree(root, { revision: "HEAD", skip: (file) => replaced.has(file), fill: (path) => copyFrom(root, path, changes), environment: false, inside }), changes };
}

/**
 * Monta una revisión pasada con `contents` encima (`[{ path, bytes }]`; `null`
 * lo borra) y después `current`, los ficheros que se toman del proyecto de
 * ahora: una comprobación nueva sobre código que ya pasó (RF2, 1.6.1), o el
 * proyecto como era antes de una entrega (RO1, 1.8.4).
 */
export async function mountRevision(root, { revision, contents = [], current = [], outputs = [], commands = [] }) {
  await scmFor(root).verify();
  const replaced = new Set([...contents.map((entry) => entry.path), ...current]);
  return mountTree(root, { revision, skip: (file) => replaced.has(file), fill: async (tree) => {
    for (const { path, bytes } of contents) {
      const target = join(tree, path);
      if (bytes === null) { await rm(target, { force: true }); continue; }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    await copyFrom(root, tree, current);
  }, outputs, commands });
}
