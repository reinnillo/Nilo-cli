import assert from "node:assert/strict";
import { checkCliCommand } from "#cli/cli";
import { nextAction } from "#work/next";

/** Todo comando que emite `next`: el paso, sus prerrequisitos, sus variantes, los de los bloqueos y los del lote lanzable. */
export function emittedCommands(payload) {
  return [payload.next?.command, ...(payload.next?.prerequisites ?? []).map((entry) => entry.command),
    ...(payload.next?.alternatives ?? []), ...(payload.blockers ?? []).map((entry) => entry.command),
    ...(payload.launch?.units ?? []).flatMap((entry) => [entry.prepare, entry.command])].filter(Boolean);
}

export function assertNextParses(payload) {
  for (const command of emittedCommands(payload)) {
    const report = checkCliCommand(command);
    assert.ok(report.ok, `next emitió un comando que la CLI no acepta: ${command} (${report.errors.join("; ")})`);
  }
}

/**
 * `next` con su contrato comprobado: las pruebas que recorren estados lo usan en
 * lugar del original, así cada estado que construyen valida lo que se emite.
 */
export async function checkedNextAction(options) {
  const payload = await nextAction(options);
  assertNextParses(payload);
  return payload;
}
