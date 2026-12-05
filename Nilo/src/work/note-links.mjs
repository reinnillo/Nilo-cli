import { readFile } from "node:fs/promises";
import { harnessPaths } from "#core/paths";
import { unitLocations } from "#work/unit-storage";

/**
 * Las units que citan cada nota (NT2, 1.4.0): número → `[{ unit, status }]`.
 *
 * El enlace vive en la unit (`notes`) y el estado de la nota se deriva de él.
 * Las units vivas se leen de sus ficheros, que son la fuente: el índice de
 * trabajo no se regenera cuando una unit cambia de estado, y una nota se vería
 * en trabajo con su unit ya en `DONE`. Las archivadas ya no cambian: salen del
 * índice, que se regenera al archivar (`archivedNoteLinks`).
 */
export async function noteLinks(root) {
  const live = await unitLocations(root);
  const links = new Map();
  const push = (note, link) => links.set(note, [...(links.get(note) ?? []), link]);
  for (const { item } of live.values()) {
    for (const note of Array.isArray(item.notes) ? item.notes : []) push(note, { unit: item.id, status: item.status });
  }
  let archived = {};
  try {
    archived = JSON.parse(await readFile(harnessPaths(root).workIndex, "utf8")).notes ?? {};
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  for (const [note, list] of Object.entries(archived && typeof archived === "object" ? archived : {})) {
    for (const link of Array.isArray(list) ? list : []) if (!live.has(link.unit)) push(note, { unit: link.unit, status: link.status });
  }
  return links;
}

/** Lo que el índice de trabajo guarda de las units archivadas que citan notas: número → `[{ unit, status }]`, en orden. */
export function archivedNoteLinks(archived) {
  const links = {};
  for (const unit of archived) for (const note of unit.notes ?? []) (links[note] ??= []).push({ unit: unit.id, status: unit.status });
  for (const list of Object.values(links)) list.sort((left, right) => left.unit.localeCompare(right.unit));
  return Object.fromEntries(Object.entries(links).sort(([left], [right]) => left.localeCompare(right)));
}
