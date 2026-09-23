import { readHistory, recordHistory } from "#work/history";
import { getWorkItem } from "#work/work-items";
import { resolveProject } from "#core/paths";
import { codeRunDeliveries, readUnitCodeRun } from "#execution/code-run-candidate";

/**
 * Roles que una unit obliga a hacer participar, derivados de lo que la unit ya
 * declara: su riesgo y las superficies de su write-set.
 *
 * Medido antes de escribir esto: 154 delegaciones reales repartidas 90 a
 * developer, 16 a frontend-developer, 10 a auditor y 1 a product-designer. Nada
 * decidia cuando hacia falta un rol, asi que se delegaba a developer por defecto
 * y lo demas cuando alguien se acordaba. La matriz existia; la decision, no.
 *
 * La derivacion es deliberadamente delgada. Los gates anteriores de este arnes
 * se desactivaron porque la friccion hacia imposible trabajar, y un gate apagado
 * no protege nada. `docs`, `low` y `medium` no derivan ningun rol: el valor no
 * esta en exigir mucho, sino en que lo exigido sea mecanico y no dependa de la
 * memoria del orquestador.
 *
 * El orquestador puede anadir roles; no puede quitar los derivados.
 */

const AUDITED_RISKS = new Set(["high", "critical", "l5"]);

/**
 * Unit que `close` no cierra sin un certificado: la misma regla que aplica
 * `close`. Todo `kind=code` la cumple aunque su riesgo sea bajo o medio, porque
 * el ciclo de código termina en `code:run:audit`, que exige el runner aislado.
 * Los avisos previos (`next`, `quality:doctor`) tienen que usar esta misma
 * definición o el bloqueo sólo aparece después de haber hecho el trabajo.
 */
export function requiresCertification(item) {
  return item?.kind === "code" || AUDITED_RISKS.has(item?.risk);
}

/**
 * `history:record` con la regla de certificación delante (C3, 5.12.0).
 *
 * Un PASS del auditor registrado a mano sobre una unit que exige recibo la
 * llevaba a AWAITING_ORCHESTRATOR sin audit receipt: `close:prepare` lo exige y
 * nadie podía firmarlo, porque ese PASS no deja huella del candidato para la
 * ventana de certificación. Se rechaza antes de escribir y se remite a
 * `audit:create`, que registra el mismo PASS junto con su recibo. `audit:create`
 * y `code:run:audit` siguen escribiendo su evento por su propia vía.
 */
export async function recordRoleOutcome(options) {
  if (options.role === "auditor" && options.outcome === "PASS") {
    const root = await resolveProject(options.project ?? ".");
    const { item } = await getWorkItem(root, options.id);
    if (requiresCertification(item)) {
      throw new Error(`HISTORY-AUDITOR-PASS-REQUIRES-RECEIPT: ${options.id} exige audit receipt para cerrar (${item.kind === "code" ? "kind=code" : `riesgo ${item.risk}`}), `
        + "y un PASS registrado con history:record no deja firmarlo. No se escribió nada: registra el PASS con su recibo mediante "
        + `nilo audit:create --id ${options.id} --auditor-agent ${options.agentId ?? "AGENT_ID"} --verdict PASS --run-id ID --quality-plan PATH`
        + (item.kind === "code" ? ", o con nilo code:run:audit si la unit tiene ciclo de código" : ""));
    }
  }
  return recordHistory(options);
}

/** Superficies del write-set, con las mismas reglas que usa el Quality Plan. */
export function surfacesForPaths(paths = []) {
  const result = new Set();
  for (const path of paths) {
    const value = String(path).toLowerCase();
    if (/(auth|session|permission|tenant|idor|security|secret)/.test(value)) result.add("security");
    if (/(api|schema|contract|webhook)/.test(value)) result.add("contract-api");
    if (/(database|migration|prisma|sql)/.test(value)) result.add("data");
    if (/(infra|deploy|cloudflare|\.github\/workflows)/.test(value)) result.add("infrastructure");
  }
  return [...result].sort();
}

export function requiredRolesFor(item) {
  const surfaces = surfacesForPaths(item?.write_set ?? []);
  const required = new Map();
  const add = (role, reason) => { if (!required.has(role)) required.set(role, reason); };

  if (AUDITED_RISKS.has(item?.risk)) add("auditor", `riesgo ${item.risk} exige certificacion independiente`);
  // `close` exige el audit receipt a todo kind=code sea cual sea su riesgo: sin
  // derivarlo aqui, `next` mostraba `required_roles: []` durante todo el ciclo.
  else if (item?.kind === "code") add("auditor", "kind=code exige certificacion independiente (audit receipt) para cerrar");
  // security-adversary queda fuera del desarrollo diario por decision explicita:
  // se usa en pruebas aisladas. L5 es precisamente ese caso deliberado, y ahi la
  // superficie de seguridad del write-set lo confirma en vez de inventarlo.
  if (item?.risk === "l5") {
    add("security-adversary", surfaces.includes("security")
      ? "riesgo l5 sobre superficie de seguridad declarada"
      : "riesgo l5");
  }
  return [...required].map(([role, reason]) => ({ role, reason })).sort((a, b) => a.role.localeCompare(b.role));
}

/**
 * Roles que producen un candidato auditable. El auditor certifica un diff contra
 * su Quality Plan; una propuesta o un plan no son eso.
 */
const CANDIDATE_ROLES = new Set(["developer", "product-designer", "frontend-developer"]);

/** Por que la obligacion del auditor es condicional y no absoluta. */
export const CANDIDATE_CONDITION =
  "solo si la unit produce un candidato auditable: un evento de developer o product-designer en el historial, o una entrega en su code-run";

/** Esta unit ya no puede producir un candidato nuevo. */
const TERMINAL = new Set(["DONE", "BLOCKED"]);

/** Un rol derivado se satisface cuando participo de verdad: dejo un evento en el
 * historial de la unit. Declararlo en la delegacion no basta, igual que salir con
 * `exit_code: 0` no demuestra cobertura.
 *
 * El candidato tambien existe si el code-run registra una entrega: el run es la
 * fuente de verdad y el historial puede haber perdido el evento `developer`
 * (#43). Mirar solo el historial eximia de auditoria a una unit que la tuvo, y
 * `close:prepare` descartaba su recibo PASS (#46). `audit:create` lee lo mismo. */
export function producedCandidate(history, run = null) {
  return (history?.events ?? []).some((event) => CANDIDATE_ROLES.has(event.role)) || codeRunDeliveries(run).length > 0;
}

/**
 * Estado de cada rol obligatorio, que es lo unico que responde la pregunta que
 * de verdad se hace quien planifica: "¿tengo que llevar esto a AWAITING_AUDIT?".
 *
 * Antes habia dos respuestas distintas a esa pregunta. `requiredRolesFor` decide
 * solo por riesgo y es la que alimentaba `work:list`; la exencion por candidato
 * auditable vivia dentro de `verifyRequiredRoles` y solo se evaluaba al cerrar.
 * Asi, `work:list` anunciaba un auditor que el cierre no iba a exigir. Medido en
 * produccion: tres units `high` de `planner`/`architect` ya en DONE seguian
 * declarando `auditor` obligatorio, y un agente gasto una investigacion entera
 * buscando una transicion a AWAITING_AUDIT que nadie le iba a pedir.
 *
 * La correccion no es filtrar la fila —desaparecer tambien miente, porque en una
 * unit sin empezar el auditor todavia puede hacer falta— sino decir en que
 * estado esta y bajo que condicion:
 *
 *   - `SATISFIED`  ya participo.
 *   - `REQUIRED`   falta y bloquea el cierre ahora mismo.
 *   - `CONDITIONAL` no hace falta todavia; hara falta si aparece el candidato.
 *   - `EXEMPT`     la unit ya no puede producirlo, asi que nunca hara falta.
 */
export function requiredRoleStatus(item, history, run = null) {
  const participated = new Set((history?.events ?? []).map((event) => event.role));
  const candidate = producedCandidate(history, run);
  const terminal = TERMINAL.has(item?.status);
  return requiredRolesFor(item).map((entry) => {
    if (entry.role !== "auditor") {
      return { ...entry, status: participated.has(entry.role) ? "SATISFIED" : "REQUIRED" };
    }
    // La condicion solo acompana a los estados donde todavia decide algo: en
    // SATISFIED y EXEMPT ya no cambia nada y repetirla en cada fila de `work:list`
    // solo entierra lo que si importa.
    if (participated.has(entry.role)) return { ...entry, status: "SATISFIED" };
    if (candidate) return { ...entry, status: "REQUIRED", condition: CANDIDATE_CONDITION };
    if (terminal) return { ...entry, status: "EXEMPT" };
    return { ...entry, status: "CONDITIONAL", condition: CANDIDATE_CONDITION };
  });
}

/** Estado de los roles con todo lo que decide el candidato: historial y code-run. */
export async function unitRoleStatus(root, item) {
  return requiredRoleStatus(item, await readHistory(root, item.id), await readUnitCodeRun(root, item.id));
}

export async function verifyRequiredRoles(root, id, item) {
  const history = await readHistory(root, id);
  const run = await readUnitCodeRun(root, id);
  const required = requiredRoleStatus(item, history, run);
  // Solo `REQUIRED` bloquea. `CONDITIONAL` es la salida del punto muerto que
  // dejaba sin ruta hacia DONE a las units de `planner` y `architect`: entregan a
  // AWAITING_ORCHESTRATOR, el auditor solo reclama desde AWAITING_AUDIT, y
  // `createAuditReceipt` exige ademas un evento de developer que no existe.
  const missing = required.filter((entry) => entry.status === "REQUIRED");
  return { ok: !missing.length, required, missing, produced_candidate: producedCandidate(history, run) };
}
