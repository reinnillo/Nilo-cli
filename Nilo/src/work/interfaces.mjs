import { INITIATIVE_ID, assertObject, assertString } from "#core/json";
import { withLock } from "#core/lock";
import { either, p, t } from "#core/texts";
import { isGlobalHealthCommand, saveContractValidation } from "#quality/quality-validations";
import { detectCycles } from "#work/dependency-graph";
import { dependencyRefs, withDependencies } from "#work/dependency-refs";
import { harnessPaths, resolveProject } from "#core/paths";
import { INTERFACE_KEYS, interfaceHash, interfaceMark, interfaceSides, interfacesOf, sameFields, sameInterface, unitInterfaces } from "#work/interface-shape";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { assertStoreIntegrity } from "#work/store-journal";
import { assertInitiativeTree, readArchivedTree, readInitiativeTree, treeUnits } from "#work/unit-placement";
import { unitLocations, writeTree } from "#work/unit-storage";
import { isClosed } from "#work/unit-states";
import { archivedStatuses } from "#work/work-plan";

/**
 * `nilo work:interface` (CT1, 1.8.0): lo que dos units se pasan entre sí se
 * escribe una sola vez, en el árbol de su initiative, y las dos lo reciben.
 *
 * Declararla, cambiarla o quitarla escribe un único fichero bajo el candado
 * `control`: no hay estado intermedio que el validador rechace. Lo que un cambio
 * deja vencido se deduce al leer (`interface-state`), no se escribe en cada unit.
 * Con un lado cerrado los campos no cambian: lo que ya se juzgó y publicó habla
 * con los de antes, y otra unit tiene que tomar ese lado.
 *
 * Su prueba (`check`, CT2 1.8.0) no es un campo: cambiarla no vence ninguna
 * entrega. Con todos los lados cerrados ya es una validación del proyecto, y
 * cambiarla aquí la cambia también allí.
 */
async function withInterfaces({ project, initiative, sessionId, identity, event }, change) {
  const root = await resolveProject(project);
  assertString(initiative, "initiative", { pattern: INITIATIVE_ID });
  const authority = await requirePlanningAuthority(root, { ...identity, sessionId, touches: [initiative] });
  return withLock(harnessPaths(root).locks, "control", async () => {
    await assertStoreIntegrity(root, { initiatives: [initiative] });
    const stored = await readInitiativeTree(root, initiative);
    if (!stored) throw new Error(t`INITIATIVE-UNKNOWN: no hay initiative activa ${initiative}`);
    const { $schema: _schema, schema_version: _version, ...tree } = stored.tree;
    const items = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiative).map((entry) => [entry.item.id, entry.item]));
    const actor = planningActor(authority);
    const { interfaces, ...result } = await change({ root, tree, items, actor });
    if (!interfaces) return result;
    // Una lista vacía se guarda: dice que se quitaron, también en lo archivado.
    tree.interfaces = interfaces;
    assertInitiativeTree(tree, items);
    await writeTree(root, stored.path, tree, { event, actor: actor.agent_id });
    return result;
  });
}

/** Con la prueba, quien la usa espera a quien la ofrece: que esa espera no cierre un ciclo con las que ya hay. */
async function assertNoCycle(root, tree, interfaces) {
  const refs = await dependencyRefs(root, { trees: [{ ...tree, interfaces }] });
  const entries = [...(await unitLocations(root)).values()].map((entry) => ({ id: entry.item.id, item: entry.item }));
  try { detectCycles(withDependencies(entries, refs), await archivedStatuses(harnessPaths(root))); }
  catch (error) {
    if (!error.cycle) throw error;
    throw new Error(t`INTERFACE-CYCLE: con check, quien usa la interfaz espera a quien la ofrece, y eso cierra un ${error.message}. No se escribió nada`);
  }
}

/** Declara una interfaz o cambia la que ya tiene ese id. Repetir la misma no escribe nada. */
export async function declareInterface({ project = ".", initiative, spec, reason, sessionId, ...identity } = {}) {
  assertObject(spec, t("la interfaz de --from"));
  const foreign = Object.keys(spec).filter((key) => !INTERFACE_KEYS.includes(key));
  if (foreign.length) throw new Error(t`INTERFACE-INVALID: ${foreign.join(", ")} no es de una interfaz (${INTERFACE_KEYS.join(", ")})`);
  if (typeof spec.check === "string" && isGlobalHealthCommand(spec.check)) throw new Error(t("INTERFACE-INVALID: check es la prueba que junta los dos lados, no la salud de Nilo (nilo validate)"));
  const { standing, ...declared } = await withInterfaces({ project, initiative, sessionId, identity, event: "interface-declare" }, async ({ root, tree, items, actor }) => {
    const known = interfacesOf(tree);
    const previous = known.find((entry) => entry.id === spec.id) ?? null;
    if (previous && sameInterface(previous, spec)) return { status: "unchanged", initiative, interface: previous };
    const archived = new Set(treeUnits((await readArchivedTree(root, initiative)) ?? {}).map(({ unit }) => unit.work_item_id));
    const sides = interfaceSides(spec).filter((ref) => typeof ref === "string");
    const missing = sides.filter((ref) => !items.has(ref) && !archived.has(ref));
    if (missing.length) {
      throw new Error(t`INTERFACE-UNIT-UNKNOWN: ${missing.join(", ")} no es una unit de ${initiative}; crea primero las units (nilo work:add) y después la interfaz que las nombra`);
    }
    const closed = sides.filter((ref) => !items.has(ref) || isClosed(items.get(ref).status));
    // Con todo cerrado sólo cambia su prueba, que ya es del proyecto.
    const settled = closed.length === sides.length && sides.length > 0;
    if (settled && !(previous && spec.check && sameInterface({ ...previous, check: spec.check }, spec))) {
      throw new Error(t`INTERFACE-SIDE-CLOSED: todos los lados de ${spec.id} están cerrados (${closed.join(", ")}); no queda quien trabaje contra ella`);
    }
    if (previous && !sameFields(previous, spec)) {
      if (closed.length) {
        throw new Error(t(p`INTERFACE-SIDE-CLOSED: ${closed.join(", ")} ya se cerró con los campos de antes de ${spec.id}; crea una unit que tome ese lado `,
          "(nilo work:add), nómbrala en provides o consumes en su lugar y repite el cambio. No se escribió nada"));
      }
      assertString(reason, "reason", { min: 12 });
    }
    const { changes: _changes, ...before } = previous ?? {};
    const entry = { ...spec, ...(previous ? { changes: [...(previous.changes ?? []), { previous: before, ...(reason ? { reason: reason.trim() } : {}),
      agent_id: actor.agent_id, ...(actor.session_id ? { session_id: actor.session_id } : {}), changed_at: new Date().toISOString() }] } : {}) };
    const interfaces = previous ? known.map((other) => (other === previous ? entry : other)) : [...known, entry];
    if (entry.check) await assertNoCycle(root, tree, interfaces);
    return { interfaces, status: previous ? "updated" : "declared", initiative, interface: entry,
      standing: !settled ? null : previous.check ? "kept" : "new",
      mark: interfaceMark({ id: entry.id, sha256: interfaceHash(entry) }),
      ...(previous && !sameFields(previous, spec) ? { next: t`lo que ${sides.join(t(" y "))} haya entregado contra los campos de antes vuelve a desarrollo: nilo next lo propone` } : {}) };
  });
  // La que quedó en el proyecto al cerrarse sigue a su interfaz; si el propietario la retiró, no vuelve por esto.
  if (!standing) return declared;
  const kept = await saveContractValidation(project, { initiative, id: spec.id, command: spec.check, create: standing === "new" });
  return { ...declared, ...(kept ? { validation: kept.id } : {}) };
}

/** Quita una interfaz del árbol. */
export async function removeInterface({ project = ".", initiative, id, sessionId, reason: _reason, ...identity } = {}) {
  assertString(id, "remove", { pattern: INITIATIVE_ID });
  return withInterfaces({ project, initiative, sessionId, identity, event: "interface-remove" }, ({ tree }) => {
    const known = interfacesOf(tree);
    const found = known.find((entry) => entry.id === id);
    if (!found) throw new Error(t`INTERFACE-UNKNOWN: ${initiative} no tiene la interfaz ${id} (tiene: ${known.map((entry) => entry.id).join(", ") || t("ninguna")})`);
    return { interfaces: known.filter((entry) => entry !== found), status: "removed", initiative, interface: found };
  });
}

/** Lo que impide retirar o mudar una unit que es lado de una interfaz: quedaría nombrando a quien ya no está. */
export function interfaceHolds(tree, unitId) {
  return unitInterfaces(tree, unitId).map(({ entry, side }) => ({ id: entry.id,
    detail: t`${unitId} es el lado que ${either(side === "provides", "la ofrece", "la usa")} (${interfaceSides(entry).join(", ")})`,
    remedy: t`nombra a otra unit en su lugar con nilo work:interface --initiative ${tree.id} --from FILE, o quítala con --remove ${entry.id}` }));
}
