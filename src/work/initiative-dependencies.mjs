import { p, t } from "#core/texts";
import { satisfiesDependency } from "#work/unit-states";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";

/*
 * La frontera de la initiative en el grafo de dependencias (N2, 19.0.0). Vive
 * aparte de `#work/dependency-graph`, que juzga una dependencia dentro y entre
 * bloques y por eso lee los bloques: la regla entre initiatives sólo necesita
 * la unit y su initiative, y la llaman `work:add` y `work:update`, que el
 * juicio de bloques no puede importar sin ciclo.
 */

/**
 * Las dependencias que cruzan de initiative (N2, 19.0.0). Una initiative es lo
 * que se publica sola: si una unit suya depende de una unit sin terminar de
 * otra, no llega a producción hasta que la otra termine. Hasta 19.0.0 el grafo
 * no conocía esa frontera y cada comando sólo comprobaba que la dependencia
 * existiera.
 *
 * `live` son las units vivas (`{ id, initiative, item }`); `archived`, la
 * initiative y el estado de cada archivada (`id → { initiative, status }`).
 * Devuelve cada `depends_on` que cruza, con si ya se cumple: una dependencia
 * hacia una unit terminada no hace esperar a nadie, porque esa parte ya está
 * publicada. Una referencia que no se encuentra no cruza nada: su error es otro.
 */
export function crossInitiativeDependencies(live, archived = new Map()) {
  const byId = new Map(live.map((entry) => [entry.id, entry]));
  return live.flatMap((entry) => (entry.item.depends_on ?? []).flatMap((ref) => {
    const target = byId.get(ref) ?? archived.get(ref) ?? null;
    if (!target || target.initiative === entry.initiative) return [];
    const status = target.item?.status ?? target.status ?? null;
    return [{ from: entry.id, from_initiative: entry.initiative, to: ref, to_initiative: target.initiative, status,
      satisfied: status !== null && satisfiesDependency(status) }];
  }));
}

/** Las units vivas y las archivadas, con su initiative, como las lee `crossInitiativeDependencies`. */
async function unitsByInitiative(root) {
  const live = [...(await unitLocations(root)).values()].map((entry) => ({ id: entry.item.id, initiative: entry.initiative_id, item: entry.item }));
  const archived = new Map([...(await archivedUnitLocations(root)).values()]
    .map((entry) => [entry.item.id, { initiative: entry.initiative_id, status: entry.item.status }]));
  return { live, archived };
}

/** Las dependencias cruzadas que ya hay en el proyecto: las que `validate`, `work:review` y la vista avisan. */
export async function initiativeCrossings(root) {
  const { live, archived } = await unitsByInitiative(root);
  return crossInitiativeDependencies(live, archived);
}

export const describeCrossing = (crossing) =>
  t`${crossing.from} (${crossing.from_initiative}) depende de ${crossing.to} (${crossing.to_initiative}), que está ${crossing.status ?? t("sin estado")}`;

/** El remedio de una dependencia cruzada: una sola redacción para el rechazo y el aviso. */
export const CROSS_INITIATIVE_REMEDY = t("una initiative no espera a otra: se publica sola. Si las dos partes no se publican por separado, ",
  "van en la misma initiative; si se publican por separado, quita la dependencia y que la unit funcione sin la otra ",
  "(degradación elegante) y la aproveche cuando llegue. Depender de una unit ya DONE se admite");

/**
 * El único control de las escrituras (N2, 19.0.0): `changed` son las units
 * como quedarían (`{ id, initiative, item }`), nuevas o cambiadas. Se rechaza
 * toda dependencia cruzada sin terminar que el cambio introduce, en las dos
 * direcciones —lo que la unit necesita y lo que otras necesitan de ella—,
 * porque se compara el grafo entero antes y después. Las que ya había se avisan
 * (`initiativeCrossings`), no se rompen.
 */
export async function assertNoCrossInitiativeWait(root, changed) {
  const { live, archived } = await unitsByInitiative(root);
  const key = (crossing) => `${crossing.from}\u0000${crossing.to}`;
  const waiting = (entries) => crossInitiativeDependencies(entries, archived).filter((crossing) => !crossing.satisfied);
  const before = new Set(waiting(live).map(key));
  const replaced = new Set(changed.map((entry) => entry.id));
  const introduced = waiting([...live.filter((entry) => !replaced.has(entry.id)), ...changed]).filter((crossing) => !before.has(key(crossing)));
  if (!introduced.length) return;
  const error = new Error(t(p`WORK-DEPENDENCY-CROSS-INITIATIVE: ${introduced.length} dependencia(s) hacia otra initiative sin terminar; no se escribió nada:\n`,
    p`${introduced.map((crossing) => `  - ${describeCrossing(crossing)}`).join("\n")}\n${CROSS_INITIATIVE_REMEDY}`));
  error.code = "WORK-DEPENDENCY-CROSS-INITIATIVE";
  error.errors = introduced;
  throw error;
}
