/** Create a stable public error without coupling a domain to presentation. */
export function publicError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * `QUALITY-CONFIGURATION-REQUIRED` con la remediación que el plan ya calculó.
 *
 * El código seco obligaba a abrir el JSON del plan para descubrir qué faltaba, y
 * ni siquiera ahí estaba el porqué. Ahora el mensaje nombra las categorías, los
 * ficheros del diff que las exigen y el comando con el que se declaran.
 */
/**
 * Los pasos con dueño que llevan una categoría que falta a una validación
 * declarada: proponer (architect) y registrar (orchestrator). Un plan persistido
 * antes de 8.0.0 los trae en `owner_path` con un paso intermedio de decisión del
 * propietario, que ya no existe: se leen sin él, sin reescribir el plan firmado.
 */
export function remediationSteps(entry) {
  if (Array.isArray(entry?.role_path)) return entry.role_path;
  return (entry?.owner_path ?? []).filter((step) => step.step !== "decide");
}

export function configurationRequiredError(plan) {
  const missing = plan.missing_required_categories ?? [];
  const remediation = plan.remediation;
  const lines = [`QUALITY-CONFIGURATION-REQUIRED: el Quality Plan de ${plan.work_item_id} no es ejecutable (status ${plan.status}).`];
  if (missing.length) lines.push(`Categorias obligatorias sin validacion declarada: ${missing.join(", ")}.`);
  for (const entry of remediation?.missing_categories ?? []) {
    const why = entry.required_by.map((reason) => reason.reason).join("; ");
    const paths = entry.triggering_paths.slice(0, 5).join(", ");
    lines.push(`  ${entry.category}: ${why}.`
      + (paths ? ` Disparada por: ${paths}${entry.triggering_paths.length > 5 ? ", ..." : ""}.` : ""));
    // Nilo no inventa el comando: lo propone el architect y lo registra el
    // orchestrator. Un plan anterior a 5.11.0 no trae la secuencia y conserva
    // la plantilla de siempre.
    const steps = remediationSteps(entry);
    if (steps.length) steps.forEach((step, index) => lines.push(`    ${index + 1}. ${step.actor}: ${step.command}`));
    else lines.push(`    Declarala con: ${entry.declare_with}`);
    // Un plan anterior a 5.17.0 no trae la excepción firmada.
    if (entry.waive_with) {
      lines.push(`    Si no aplica, la exime el propietario con su passphrase: ${entry.waive_with} `
        + "(finding:accept-limitation no exime categorias).");
    }
    for (const rejected of entry.waiver_rejected ?? []) lines.push(`    Excepcion ${rejected.waiver_id} no aplicada: ${rejected.reason}.`);
  }
  for (const alternative of remediation?.alternatives ?? []) lines.push(`  ${alternative}`);
  if (!remediation) lines.push("  Vuelve a generar el plan con quality:plan para obtener la remediacion detallada.");
  return new Error(lines.join("\n"));
}
