import { NODE_DECLARATIONS, declarationErrors, isMarkedForRestructure } from "#work/phase-kinds";
import { readInitiativeTree } from "#work/unit-placement";
import { unregisteredInitiatives } from "#work/unit-storage";
import { CROSS_INITIATIVE_REMEDY, describeCrossing, initiativeCrossings } from "#work/initiative-dependencies";

/**
 * Lo que cada initiative viva resuelve y publica, y lo que la hace esperar a
 * otra (N4, 19.0.0): lo muestran `work:review`, `work:definition-report` y la
 * vista, del mismo lector. Que una initiative resuelva un solo problema no se
 * adivina leyendo su texto: el planner lo declara y esto lo pone delante del
 * propietario, que ve de un vistazo si una mezcla cosas.
 *
 * `declared` es que el árbol tiene las dos declaraciones; una marcada para
 * reestructurar sin ellas sale como no declarada. `cross_initiative` son las
 * dependencias hacia otra initiative sin terminar, con su remedio.
 */
export async function initiativeScope(root) {
  const initiatives = [];
  for (const id of (await unregisteredInitiatives(root)).registered) {
    const tree = (await readInitiativeTree(root, id))?.tree;
    if (!tree) continue;
    const fields = Object.fromEntries(Object.keys(NODE_DECLARATIONS.initiative).map((field) => [field, typeof tree[field] === "string" ? tree[field] : null]));
    initiatives.push({ id, title: tree.title ?? id, ...fields, declared: !declarationErrors("initiative", tree).length,
      restructure_required: isMarkedForRestructure(tree) });
  }
  const crossings = (await initiativeCrossings(root)).filter((crossing) => !crossing.satisfied);
  return {
    initiatives,
    undeclared: initiatives.filter((initiative) => !initiative.declared).map((initiative) => initiative.id),
    cross_initiative: crossings.map((crossing) => ({ ...crossing, problem: describeCrossing(crossing) })),
    remedy: crossings.length ? CROSS_INITIATIVE_REMEDY : null,
  };
}
