import assert from "node:assert/strict";
import { checkCliCommand } from "#cli/arguments";
import { nextAction } from "#work/next";
import { WAIT_CAUSES } from "#work/wait-cause";

/** Todo comando que emite `next`: el paso, sus prerrequisitos, sus variantes, los de los bloqueos y los del lote lanzable. */
export function emittedCommands(payload) {
  return [payload.next?.command, ...(payload.next?.prerequisites ?? []).map((entry) => entry.command),
    ...(payload.next?.alternatives ?? []), ...(payload.blockers ?? []).map((entry) => entry.command),
    ...(payload.launch?.units ?? []).map((entry) => entry.command)].filter(Boolean);
}

export function assertNextParses(payload) {
  for (const command of emittedCommands(payload)) {
    const report = checkCliCommand(command);
    assert.ok(report.ok, `next emitió un comando que la CLI no acepta: ${command} (${report.errors.join("; ")})`);
  }
}

/** Ninguna espera ni bloqueo sin su causa (F0, 1.8.0): el paso que espera, los bloqueos, el lote y lo que no puede empezar. */
export function assertWaitsHaveCause(payload) {
  const { next } = payload;
  const waits = [...(payload.blockers ?? []), ...(payload.launch?.waiting ?? []), ...(payload.waits ?? [])];
  if (next && (next.wait || next.capped || next.cause || /^Esperar /.test(next.do))) waits.push(next);
  for (const entry of waits) assert.ok(Object.hasOwn(WAIT_CAUSES, entry.cause?.code), `una espera de next sin causa: ${JSON.stringify(entry)}`);
}

/**
 * `next` con su contrato comprobado: las pruebas que recorren estados lo usan en
 * lugar del original, así cada estado que construyen valida lo que se emite.
 */
export async function checkedNextAction(options) {
  const payload = await nextAction(options);
  assertNextParses(payload);
  assertWaitsHaveCause(payload);
  return payload;
}
