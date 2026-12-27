import { assertString } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { p, t } from "#core/texts";
import { liveBlockRun } from "#work/block-runs";
import { parseBlockRef } from "#work/blocks";
import { normalizeScope } from "#work/phase-kinds";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { liveReservations, reservationOverlaps } from "#work/reservations";
import { assertStoreIntegrity } from "#work/store-journal";
import { assertInitiativeTree, readInitiativeTree } from "#work/unit-placement";
import { unitLocations, writeTree } from "#work/unit-storage";
import { isClosed } from "#work/unit-states";

/**
 * Ampliar las rutas que cubre un bloque (BS1, 1.4.1). Desde que un bloque
 * declara su ámbito al nacer (`--block-scope`), toda unit escribe dentro
 * (`WORK-TREE-SCOPE`), pero ningún comando lo cambiaba: si el plan crecía, sólo
 * quedaba abrir otro bloque y mover la unit. El ámbito no es inmutable por
 * ninguna decisión; lo que no puede cambiar es lo ya juzgado. Por eso se niega
 * con un run de bloque vivo (su auditoría está en curso) o con todas sus units
 * cerradas; con alguna abierta sí (VF2, 1.7.0: se cierran una a una), porque lo
 * que se añade sólo lo puede usar ella. También cuando lo añadido pisa la
 * reserva viva de una unit de otro bloque, como cualquier escritura.
 *
 * Pasa por el validador único del árbol y deja constancia en el bloque
 * (`scope_changes`): qué se añadió, por qué, cuándo y quién.
 */
export async function expandBlockScope({ project = ".", block: ref, add, reason, sessionId, ...identity } = {}) {
  const root = await resolveProject(project);
  const { initiative_id: initiativeId, block_id: blockId } = parseBlockRef(ref);
  const authority = await requirePlanningAuthority(root, { ...identity, sessionId, touches: [initiativeId] });
  assertString(reason, "reason", { min: 12 });
  const added = normalizeScope(add);
  return withLock(harnessPaths(root).locks, "control", async () => {
    await assertStoreIntegrity(root, { initiatives: [initiativeId] });
    const stored = await readInitiativeTree(root, initiativeId);
    if (!stored) throw new Error(t`INITIATIVE-UNKNOWN: no hay initiative activa ${initiativeId}`);
    const { $schema: _schema, schema_version: _version, ...tree } = stored.tree;
    const block = (tree.phases ?? []).flatMap((phase) => phase.blocks ?? []).find((node) => node.id === blockId);
    if (!block) throw new Error(t`BLOCK-UNKNOWN: ${ref} no es un bloque del árbol de ${initiativeId}`);
    const units = (block.units ?? []).map((unit) => unit.work_item_id);
    const locations = [...(await unitLocations(root)).values()];
    const items = new Map(locations.filter((entry) => entry.initiative_id === initiativeId).map((entry) => [entry.item.id, entry.item]));
    const run = await liveBlockRun(root, ref);
    if (run) throw new Error(t`BLOCK-SCOPE-AUDITING: ${ref} tiene su auditoría en curso (run ${run.run_id}); se juzga con el ámbito con que empezó. Amplíalo cuando termine`);
    const closed = units.filter((id) => isClosed(items.get(id)?.status));
    if (closed.length && closed.length === units.length) {
      throw new Error(t(p`BLOCK-SCOPE-CLOSED: ${ref} ya tiene todas sus units cerradas (${closed.join(", ")}), juzgadas con su ámbito; lo nuevo va en otro bloque `,
        "(nilo work:add con --block-title y --block-scope)"));
    }
    if (!Array.isArray(block.scope)) {
      throw new Error(t`BLOCK-SCOPE-UNDECLARED: ${ref} no declara ámbito (su árbol es anterior al estándar); reescríbelo con nilo work:plan:write`);
    }
    const previous = normalizeScope(block.scope);
    const scope = normalizeScope([...previous, ...added]);
    const growth = scope.filter((path) => !previous.includes(path));
    if (!growth.length) throw new Error(t`BLOCK-SCOPE-UNCHANGED: ${ref} ya cubre ${added.join(", ")}; no se escribió nada`);
    const own = new Set(units);
    const held = (await liveReservations(root)).find((entry) => !own.has(entry.unit_id) && reservationOverlaps(entry, growth));
    if (held) {
      throw new Error(t(p`BLOCK-SCOPE-RESERVED: ${growth.join(", ")} pisa la reserva viva de ${held.unit_id}; amplía el bloque cuando esa unit cierre `,
        "o lo suelte"));
    }
    const actor = planningActor(authority);
    block.scope = scope;
    block.scope_changes = [...(block.scope_changes ?? []), { added: growth, reason: reason.trim(), agent_id: actor.agent_id,
      ...(actor.session_id ? { session_id: actor.session_id } : {}), changed_at: new Date().toISOString() }];
    assertInitiativeTree(tree, items);
    await writeTree(root, stored.path, tree, { event: "block-scope", actor: actor.agent_id });
    // El bloque lo admite, pero nadie lo tiene: cada unit escribe en lo suyo (AM1, 1.8.2).
    return { status: "updated", block: ref, scope, added: growth, previous,
      next: t`Falta la unit: el bloque ya admite ${growth.join(", ")}, y ninguna lo tiene todavía. Añádelo a la que lo va a cambiar con nilo work:update --id UNIT --from PATH --reason TEXT (su write_set y sus scope.write_paths)` };
  });
}
