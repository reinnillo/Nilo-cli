import { copyFile, mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exists } from "#core/paths";
import { scmFor } from "#core/scm";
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
 * Monta el árbol de `block` con sus `units` (`[{ unit, run }]`). Devuelve su
 * ruta, la revisión de la que parte (`base`), lo que cambió y `release`, que
 * quita primero cada enlace (nunca lo enlazado) y después el árbol.
 */
export async function mountBlockTree(root, { block, units }) {
  const scm = scmFor(root);
  // Lo que se monta es lo que congeló la CLI (I2, 21.1.0): un almacén cambiado por fuera no llega a juzgarse.
  await scm.verify();
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-"));
  const path = join(parent, "tree");
  const links = [];
  const release = async () => {
    // Un enlace se quita como enlace: borrar el árbol con él dentro podría seguirlo hasta el proyecto.
    for (const link of links.reverse()) await rm(link, { force: true });
    if (await exists(path)) scm.dematerialize(path);
    await rm(parent, { recursive: true, force: true });
  };
  try {
    const own = await blockChanges(root, units);
    const replaced = new Set(own);
    const base = await scm.headId();
    scm.materialize("HEAD", path, { skip: (file) => replaced.has(file) });
    for (const file of own) {
      const source = join(root, file);
      const target = join(path, file);
      if (await exists(source)) {
        await mkdir(dirname(target), { recursive: true });
        await copyFile(source, target);
      } else await rm(target, { force: true });
    }
    const outputs = units.map(({ run }) => run?.unit?.acceptance?.visual_evidence).filter(Boolean);
    for (const entry of scm.environmentPaths().filter((file) => file.split("/")[0] !== HARNESS_STATE)) {
      await placeEnvironment(root, path, entry, outputs, links);
    }
    return { path, base, changes: own, release };
  } catch (error) {
    await release();
    throw new Error(`BLOCK-TREE-UNAVAILABLE: no se pudo montar el árbol aislado del bloque ${block} (HEAD más lo reservado por sus `
      + `units): ${error.message}. El bloque no se juzga sobre el árbol compartido, que mezcla el trabajo a medias de otras units`);
  }
}
