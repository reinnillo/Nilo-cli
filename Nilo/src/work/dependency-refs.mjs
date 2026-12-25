import { interfaceDependencies } from "#work/interface-shape";
import { readInitiativeTree } from "#work/unit-placement";
import { unitLocations } from "#work/unit-storage";

/**
 * De qué depende cada unit: su `depends_on` y, si usa una interfaz con prueba
 * (CT2, 1.8.0), la unit que la ofrece. Lo segundo se deduce de los árboles cada vez
 * y no se guarda en la unit. Es la única lectura de quien decide un orden o una
 * espera; `depends_on` a secas es sólo lo que alguien declaró.
 *
 * `initiatives` acota los árboles que se leen; `trees`, los que aún no están escritos.
 */
export async function dependencyRefs(root, { initiatives = null, trees = [] } = {}) {
  const given = new Set(trees.map((tree) => tree.id));
  const ids = initiatives ?? [...new Set([...(await unitLocations(root)).values()].map((entry) => entry.initiative_id))];
  const stored = await Promise.all(ids.filter((id) => id && !given.has(id)).map(async (id) => (await readInitiativeTree(root, id))?.tree));
  const providers = interfaceDependencies([...trees, ...stored.filter(Boolean)]);
  return (item) => (providers.has(item.id) ? [...new Set([...(item.depends_on ?? []), ...providers.get(item.id)])] : item.depends_on ?? []);
}

/** Las entradas `{ id, item }` con todas sus dependencias a la vista, para recorrer el grafo. No se escriben. */
export const withDependencies = (entries, refs) => entries.map((entry) => ({ ...entry, item: { ...entry.item, depends_on: refs(entry.item) } }));
