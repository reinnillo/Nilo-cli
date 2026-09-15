import { rm } from "node:fs/promises";
import { readJson } from "#core/json";
import { exists, underRoot } from "#core/paths";

/**
 * Gate de cobertura de una validación.
 *
 * El Quality Plan comprobaba que una validación `required` se ejecutara y
 * devolviera `exit_code: 0`. No comprobaba que hubiera ejercido lo que dice
 * ejercer, y esas dos cosas no son la misma: una prueba que nunca alcanza su
 * objetivo devuelve 0 igual que una que lo alcanza y pasa. El caso real que
 * motivó esto fue una auditoría E2E cuyo barrido de scroll nunca llegaba a la
 * escena que auditaba: como su métrica contaba pasos con el elemento en
 * pantalla, y el elemento nunca entraba en pantalla, el contador era 0, la
 * aserción `toBe(0)` pasaba sola y el Harness firmaba un PASS con evidencia
 * que no demostraba nada. Habría aprobado igual con el contenido borrado.
 *
 * El Harness no puede saber por sí mismo si una prueba ejerció su objetivo:
 * sólo ve un comando y un código de salida. Así que la validación lo declara y
 * lo demuestra. La declaración vive en `quality.validations[].coverage`, y la
 * prueba deja un recibo con contadores reales. El recibo se borra antes de
 * ejecutar, de modo que uno viejo nunca puede satisfacer el gate.
 *
 * Una validación sin `coverage` se comporta exactamente como antes.
 */

export const COVERAGE_UNPROVEN = "COVERAGE-UNPROVEN";

export function coverageDeclaration(validation) {
  const coverage = validation?.coverage;
  if (!coverage) return null;
  const requires = coverage.requires ?? {};
  if (typeof coverage.receipt !== "string" || !coverage.receipt.trim()) {
    throw new Error(`coverage de ${validation.id} requiere receipt`);
  }
  const entries = Object.entries(requires);
  if (!entries.length) throw new Error(`coverage de ${validation.id} requiere al menos un contador en requires`);
  for (const [counter, minimum] of entries) {
    if (!Number.isInteger(minimum) || minimum < 1) {
      throw new Error(`coverage de ${validation.id}: el mínimo de ${counter} debe ser un entero >= 1`);
    }
  }
  return { receipt: coverage.receipt, requires };
}

/**
 * Borra el recibo anterior. Sin esto, un recibo de una corrida previa dejaría
 * pasar el gate aunque la prueba de esta corrida no cubriera nada.
 */
export async function clearCoverageReceipt(root, validation) {
  const declaration = coverageDeclaration(validation);
  if (!declaration) return null;
  const path = underRoot(root, declaration.receipt);
  await rm(path, { force: true });
  return declaration.receipt;
}

/**
 * Verifica el recibo que la prueba dejó en esta corrida. Devuelve el veredicto
 * y los contadores observados para que queden en la evidencia y sean audibles
 * después, no sólo un booleano.
 */
export async function verifyCoverage(root, validation) {
  const declaration = coverageDeclaration(validation);
  if (!declaration) return null;
  const path = underRoot(root, declaration.receipt);
  const base = { declared: declaration, receipt: declaration.receipt };
  if (!(await exists(path))) {
    return { ...base, ok: false, counters: null,
      errors: [`la validación no dejó recibo de cobertura en ${declaration.receipt}`] };
  }
  let receipt;
  try { receipt = await readJson(path); }
  catch (error) { return { ...base, ok: false, counters: null, errors: [`recibo de cobertura ilegible: ${error.message}`] }; }

  const errors = [];
  if (receipt.validation_id !== validation.id) {
    errors.push(`el recibo declara validation_id ${receipt.validation_id ?? "ausente"} y no ${validation.id}`);
  }
  const counters = receipt.counters ?? {};
  for (const [counter, minimum] of Object.entries(declaration.requires)) {
    const observed = counters[counter];
    if (!Number.isFinite(observed)) errors.push(`el recibo no reporta el contador ${counter}`);
    else if (observed < minimum) errors.push(`${counter} observado ${observed}, mínimo exigido ${minimum}`);
  }
  return { ...base, ok: errors.length === 0, counters, errors };
}
