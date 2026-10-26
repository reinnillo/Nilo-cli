import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { archiveRetired } from "#install/release-13-migration";

/**
 * Migración a 15.0.0: un solo flujo. Lo que 15.0.0 retira no se borra, se
 * archiva, como en 13.0.0.
 *
 * - Flash (F4) era un segundo carril con su registro (`.Nilo/work/flash/`): su
 *   velocidad pasa al flujo único y su despliegue va detrás del juez (F3). Los
 *   flashes, abiertos o no, pasan a `.Nilo/runtime/legacy-15/`; los abiertos se
 *   dicen en el informe, porque lo que quedó desplegado sin commit se retoma
 *   como una unit. La guía `flash` que instalaba el producto se retira.
 * - El límite de contexto (C1) retenía los mensajes del propietario pasado el
 *   30 % (`.Nilo/runtime/relay/held-*.json`). Los que nunca llegaron se archivan
 *   y se dicen en el informe; el hook que negaba herramientas se retira.
 *
 * Puro respecto al disco, como `release13Archive`: devuelve contenido, retiradas
 * e informe para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_15 = ".Nilo/runtime/legacy-15";

const RETIRED_DIRECTORIES = Object.freeze([".Nilo/work/flash"]);
export const RETIRED_HARNESS_FILES_15 = Object.freeze([".Nilo/guides/flash.md", ".Nilo/hooks/context-gate.mjs",
  // C3: el handoff es bajo demanda (nilo generate --handoff); el que quedó de 14.x es una foto vieja.
  ".Nilo/HANDOFF.md", ".Nilo/runtime/handoff-source.json",
  // C2: el hook del relevo pasa a ser el de autonomía; agents:integration escribe los nuevos.
  ".Nilo/hooks/claude-relay-hook.mjs", ".Nilo/hooks/codex-relay-hook.mjs"]);

/** Los flashes que no llegaron a DONE: lo que quedó en producción sin auditar ni commitear. */
async function openFlashes(root) {
  const directory = join(root, ".Nilo", "work", "flash");
  if (!(await exists(directory))) return [];
  const open = [];
  for (const name of (await readdir(directory)).filter((entry) => /^FLASH-\d{3,}\.json$/.test(entry)).sort()) {
    const flash = await readJson(join(directory, name)).catch(() => null);
    if (flash && flash.status !== "DONE") open.push({ id: flash.id, status: flash.status, request: flash.requested?.text ?? null });
  }
  return open;
}

/**
 * Lo que dejó el relevo en `.Nilo/runtime/relay`: los mensajes del propietario
 * que el límite retuvo y ninguna sesión recibió (C1), y la cadena de relevos, su
 * último fallo y la salida de los relevos de Codex (C2). La presencia y el
 * progreso se quedan: son de la autonomía.
 */
async function relayState(root) {
  const directory = join(root, ".Nilo", "runtime", "relay");
  if (!(await exists(directory))) return { files: [], prompts: [] };
  const names = await readdir(directory);
  const held = names.filter((entry) => /^held-.+\.json$/.test(entry)).sort().map((name) => `.Nilo/runtime/relay/${name}`);
  const relay = names.filter((entry) => ["chain.jsonl", "failure.json"].includes(entry) || /^codex-.+\.(?:jsonl|log)$/.test(entry)).sort()
    .map((name) => `.Nilo/runtime/relay/${name}`);
  const prompts = [];
  for (const file of held) prompts.push(...((await readJson(join(root, file)).catch(() => null))?.prompts ?? []));
  return { files: [...held, ...relay], prompts: prompts.sort((left, right) => Date.parse(left.at) - Date.parse(right.at)) };
}

export async function release15Archive(root) {
  const open = await openFlashes(root);
  const held = await relayState(root);
  const archive = await archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_15, directories: RETIRED_DIRECTORIES, files: held.files,
    harnessFiles: RETIRED_HARNESS_FILES_15 });
  const report = {
    ...(open.length ? { open_flashes: open, archive: `${LEGACY_ARCHIVE_15}/work/flash`,
      next: "lo que un flash abierto dejó sin auditar ni commitear se retoma como una unit: nilo work:add --from PATH con su documento como contexto" } : {}),
    ...(held.prompts.length ? { held_prompts: held.prompts,
      held_next: "son mensajes del propietario que el límite de contexto retuvo y no llegaron a ninguna sesión: atiéndelos" } : {}),
  };
  return { ...archive, report: Object.keys(report).length ? report : null };
}
