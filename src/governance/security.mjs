import { resolveProject } from "#core/paths";
import { t, toOwner } from "#core/texts";
import { readHistory } from "#work/history-store";
import { requireAuthorization } from "#work/human-gate";

/**
 * La prueba activa del agente hack (R3, 14.0.0): actúa sobre un entorno, así que
 * la autoriza el propietario por adelantado en el Human-Gate de la initiative. Hasta
 * 13.x además hacía falta un recibo sellado de 24 h (`security:authorize`) que
 * repetía esa misma autorización con más campos; su claim lo pedía por ruta.
 * Ahora el claim pregunta al Human-Gate: si no hay pregunta, Nilo la añade y la
 * unit espera; si la respuesta es no, la prueba no se hace.
 */
export const ACTIVE_TEST_QUESTION = toOwner(() => t("¿Autorizas que Nilo haga pruebas de ataque reales para comprobar la seguridad de este trabajo?"));

export function activeTestAuthorization(root, id) {
  return requireAuthorization(root, id, { header: () => t("Seguridad"), question: ACTIVE_TEST_QUESTION });
}

export async function verifySecurityRetestPrerequisite(project = ".", id) {
  const root = await resolveProject(project);
  const history = await readHistory(root, id);
  if (!history) return { ok: false, errors: [t("no existe historial de auditoria")] };
  const certified = [...(history.events ?? [])].reverse().find((event) => event.role === "auditor" && event.outcome === "PASS");
  return certified
    ? { ok: true, errors: [], auditor_event: certified }
    : { ok: false, errors: [t("mitigacion sin certificacion PASS del auditor")] };
}
