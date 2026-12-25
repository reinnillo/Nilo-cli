import { p, t } from "#core/texts";
import { interfaceHash, interfaceMark, unitInterfaces } from "#work/interface-shape";
import { readInitiativeTree } from "#work/unit-placement";

/**
 * Las interfaces de una unit frente a lo que entregó (CT1, 1.8.0). Cada entrega
 * guarda la huella de las suyas; si ya no es la del árbol, la entrega está
 * vencida: se hizo contra otros campos. Se deduce al leer.
 */

/** Las interfaces de la unit con su lado y su huella de ahora. */
export async function interfacesOfUnit(root, initiativeId, unitId) {
  if (!initiativeId) return [];
  const tree = (await readInitiativeTree(root, initiativeId))?.tree;
  return unitInterfaces(tree, unitId).map(({ entry, side }) => ({ id: entry.id, side, sha256: interfaceHash(entry), entry }));
}

/** Lo que guarda una entrega de ellas. */
export const interfaceStamps = (interfaces) => interfaces.map(({ id, sha256 }) => ({ id, sha256 }));

/** Las de ahora que no son las que `stamps` vio: cambiadas o declaradas después. */
export function changedInterfaces(interfaces, stamps = []) {
  const seen = new Map((stamps ?? []).map((stamp) => [stamp.id, stamp.sha256]));
  return interfaces.filter((entry) => seen.get(entry.id) !== entry.sha256);
}

/**
 * Las huellas con las que se registra una entrega. Si una interfaz cambió desde
 * que se abrió la ronda, quien entrega la trabajó con el brief de antes: lo dice
 * nombrando la de ahora (`interfaces` de su respuesta), que sólo está en el brief
 * nuevo. Sin eso la entrega nacería al día sin estarlo.
 */
export function deliveryStamps(interfaces, { opened, acknowledged, briefCommand }) {
  const named = new Set(Array.isArray(acknowledged) ? acknowledged : []);
  const unseen = changedInterfaces(interfaces, opened).filter((entry) => !named.has(interfaceMark(entry)));
  if (unseen.length) {
    throw new Error(t(p`CODE-DELIVERY-INTERFACE-CHANGED: ${unseen.map((entry) => entry.id).join(", ")} cambió mientras trabajabas; relee sus campos con ${briefCommand}, `,
      "ajusta tu código y entrega con \"interfaces\": [las marcas id@huella que da ese brief]. No se escribió nada"));
  }
  return interfaceStamps(interfaces);
}
