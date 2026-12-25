import { PROVIDER_EFFORTS, acceptsModel, modelClass, modelFamily, resolveModel, supportedEffort } from "#agents/model-catalog";
import { t, toAgent } from "#core/texts";

/**
 * El alcance primario de cada rol en `.Nilo/` son áreas que redacta un agente
 * en la tabla de propiedad (`HARNESS_AREAS`, I1 21.1.0): el bloque de contrato
 * lo pone en el prompt como autoridad, y hasta 21.0.0 nombraba áreas que el gate
 * deniega (`.Nilo/work/queue/**`) o que sólo escribe la CLI (`runtime/findings`).
 */
export const ROLE_CATALOG = toAgent(() => Object.freeze({
  orchestrator: role("control-plane", "coordination-and-planning", false,
    [".Nilo/runtime/planning/**", ".Nilo/runtime/human-gate-answers.json", ".Nilo/docs/**"],
    ["product implementation", "fake delegation", "self-audit", "acceptance invention", "unapproved stack decision"],
    t("Planifica (units, dependencias, riesgos, write-sets y aceptación verificable), decide lo que no es del propietario, coordina especialistas y aplica gates; no implementa producto.")),
  developer: role("implementation", "declared-write-set", true,
    ["product paths declared by the unit"],
    ["scope expansion", "self-audit", "silent test omission", "silent design divergence"],
    t("Implementa únicamente el candidato, de interfaz o de servidor, y produce evidencia de las validaciones requeridas.")),
  "ui-ux": role("implementation", "declared-write-set", true,
    ["interface paths declared by the unit", ".Nilo/docs/**"],
    ["generic design", "scope expansion", "self-audit", "silent test omission"],
    t("Dueño de todo lo que ve el usuario: diseña e implementa pantallas, componentes, estilos y recursos con creatividad desbordante, y produce evidencia de las validaciones requeridas.")),
  auditor: role("independent-assurance", "candidate-read-and-evidence", true,
    ["candidate diff", ".Nilo/runtime/evidence/**"],
    ["candidate implementation", "self-certification", "unscoped regression"],
    t("Certifica independientemente el candidato y clasifica hallazgos sin implementar correcciones.")),
  debugger: role("diagnostics", "diagnosis-only", true,
    ["candidate and failure evidence", ".Nilo/runtime/evidence/**"],
    ["product fix", "scope expansion", "second escalation", "self-audit"],
    t("Diagnostica una unit bloqueada, entrega causa y reproducción mínima, y permite como máximo una escalación.")),
  explorer: role("discovery", "read-only-exploration", true,
    [".Nilo/exploration/drafts/**"],
    ["product writes", "unregistered evidence", "mutation"],
    t("Explora un grupo de dimensiones del proyecto con sondas de sólo lectura y registra cada conclusión como hallazgo con su evidencia; no cambia nada.")),
  hack: role("L5", "passive-read-only", true,
    [".Nilo/runtime/evidence/**"],
    ["product writes", "fix implementation", "commit", "push", "unapproved active test"],
    t("Ataca como un adversario real: discovery pasivo o una prueba activa autorizada en el Human-Gate, y sólo repite el mismo retest seguro.")),
}));

function role(classification, defaultAccess, delegable, primary, forbidden, contract) {
  return Object.freeze({ classification, default_access: defaultAccess, delegable, providers: ["claude", "codex"],
    primary: Object.freeze(primary), forbidden: Object.freeze(forbidden), contract });
}

export const ROLE_IDS = Object.freeze(Object.keys(ROLE_CATALOG));

/**
 * Roles retirados en 2.1.7. `frontend-developer` se disolvió en `developer`
 * porque su única diferencia era qué rutas tocaba, y eso ya lo declara la unit;
 * `plan-maintainer` se disolvió en `planner`, misma autoridad de planificación.
 *
 * Se conservan aquí porque el historial es inmutable: hay delegaciones y eventos
 * ya escritos con esos roles y `agentRuntimeDoctor` los leería como desconocidos.
 * Se aceptan al leer evidencia pasada; nunca para una delegación nueva.
 *
 * `architect` se funde en `planner` en 9.0.0 (P1): investigaba sin fijar el
 * alcance, y el planner fijaba el write-set sin estar obligado a investigar.
 *
 * `skill-curator` sale en 13.0.0 con el registro de skills: las skills son del
 * proveedor, y aprobar la de otro rol era una aprobación entre agentes que 8.0.0
 * y 9.0.0 ya habían retirado. Lo que hiciera falta investigar lo hace el planner.
 *
 * `product-designer` pasa a `ui-ux` en 14.0.0 (R1): especificaba y entregaba un
 * contrato a otro rol, así que lo que se ve lo terminaba escribiendo el
 * developer. El agente UI/UX diseña e implementa.
 *
 * `security-adversary` pasa a `hack` en 14.0.0 (R3): el mismo contrato L5, con la
 * prueba activa autorizada en el Human-Gate y sin el recibo sellado de 24 h.
 *
 * `planner` sale en 20.0.0 (P3): arrancaba sin la conversación y reconstruía lo
 * que la sesión principal ya sabía. Planifica el orchestrator con su sesión, y
 * los roles que iban al planner van ahora a él.
 */
export const RETIRED_ROLE_IDS = Object.freeze(["frontend-developer", "plan-maintainer", "harness-maintainer", "architect", "skill-curator", "product-designer",
  "security-adversary", "planner"]);
export const RETIRED_ROLE_REPLACEMENT = Object.freeze({ "frontend-developer": "developer", "plan-maintainer": "orchestrator", "harness-maintainer": "developer",
  architect: "orchestrator", "skill-curator": "orchestrator", "product-designer": "ui-ux", "security-adversary": "hack", planner: "orchestrator" });

/**
 * Roles que trabajan una unit de código (`kind: code`): su ciclo `code:run`, su
 * claim y su entrega. El developer es el de por defecto; el agente UI/UX, el de
 * lo que ve el usuario. Única fuente para el work-item, el run y `next`.
 */
export const CODE_ROLES = Object.freeze(["developer", "ui-ux"]);
export const DEFAULT_CODE_ROLE = "developer";
/** El dueño exclusivo de las rutas de interfaz (`config.ui.paths`, R2 14.0.0). */
export const UI_ROLE = "ui-ux";
export const isCodeRole = (role) => CODE_ROLES.includes(role);

/**
 * Marca de los perfiles nativos de subagente que escribe la integración
 * (`.claude/agents/nilo-<rol>.md`, M3 14.0.0). Con ella la integración repone el
 * perfil que generó Nilo y `upgrade` retira el de un rol retirado, sin tocar el
 * que escribió el propietario. Hasta 13.x lo escribía `agents:profiles:sync`,
 * con su propia marca, que se sigue reconociendo.
 */
export const GENERATED_PROFILE_MARKER = "<!-- Generated by Nilo from .Nilo/prompts; nilo agents:integration --apply restores it. Do not edit. -->";
const LEGACY_PROFILE_MARKERS = Object.freeze(["<!-- Generado por Nilo desde .Nilo/prompts; nilo agents:integration --apply lo repone. No editar. -->",
  "<!-- Generado por `nilo agents:profiles:sync`; fuente de verdad: .Nilo. No editar. -->"]);

export const isGeneratedProfile = (content) => [GENERATED_PROFILE_MARKER, ...LEGACY_PROFILE_MARKERS].some((marker) => content.includes(marker));

/**
 * El rechazo de un rol retirado, o null si no lo es. Única redacción para toda
 * entrada que recibe un rol (delegación, claim, historial, decisión, brief,
 * `assigned_role`): cada una decía algo distinto y ninguna a quién va el trabajo.
 */
export function retiredRoleError(role) {
  if (!Object.hasOwn(RETIRED_ROLE_REPLACEMENT, role)) return null;
  return new Error(t`ROLE-RETIRED: ${role} es un rol retirado; su trabajo es del ${RETIRED_ROLE_REPLACEMENT[role]}`);
}

/**
 * `harness-maintainer` se retira en 2.1.9. Restringirlo al repositorio del
 * producto no bastaba: mientras el rol existiera, seguia siendo un rol capaz de
 * escribir `.Nilo/**` completo, y su uso medido estaba 17 de 17 veces en
 * proyectos consumidores.
 *
 * No orfana nada. En el repositorio del producto el codigo del Harness *es* el
 * producto, asi que lo cubre `developer` con el write-set que declare la unit.
 * En un consumidor, cada zona de `.Nilo/**` ya tiene un rol mas estrecho:
 * queue, docs y runtime de agentes son del `orchestrator`, evidencia de
 * `auditor` y `debugger`.
 *
 * Desde 20.0.0 (P3) una unit de planificación, exploración o entrega se asigna
 * al orchestrator, que la trabaja en su sesión: es asignable pero no se delega.
 */
export const ASSIGNABLE_ROLE_IDS = ROLE_IDS;
export const DELEGATE_ROLE_IDS = Object.freeze(ROLE_IDS.filter((id) => id !== "orchestrator"));

/**
 * Los roles que, sin ajuste del propietario, ejecuta la CLI que no es la
 * principal (E1, 22.5.0; decisión del propietario, 2026-11-24): cuidan el
 * consumo de la cuenta principal. El resto corre por defecto en la sesión
 * principal. Desde EJ1 (1.6.0) es sólo el valor por defecto: el propietario lo
 * cambia por rol con `agent_runtime.roles.<rol>.executor`.
 */
export const ROLE_EXECUTOR_ROLES = Object.freeze(["developer", "explorer"]);

/** Roles con brief propio (`nilo brief`): lo que cada uno necesita en su momento del ciclo. */
export const BRIEF_ROLES = Object.freeze(["developer", "ui-ux", "auditor", "debugger"]);
export const PROVIDER_IDS = Object.freeze(["claude", "codex"]);

/**
 * Quién ejecuta un rol delegado (EJ1, 1.6.0): `principal`, el subagente de la
 * sesión que delega; `other`, la CLI que no es la principal; o un proveedor, que
 * corre como subagente si es el de la sesión y como run de rol si no.
 */
export const ROLE_EXECUTOR_CHOICES = Object.freeze(["principal", "other", ...PROVIDER_IDS]);
const EXECUTOR_ACCOUNT = /^([a-z]+):([A-Za-z0-9._-]+)$/;
/**
 * Lo que dice un ejecutor (MC6, 1.7.3), en orden de preferencia: `principal`,
 * `other`, un proveedor o una cuenta concreta (`claude:trabajo`), sola o en una
 * lista separada por comas. Cada uno es `{ choice }` o `{ provider, account }`,
 * con `account` null si vale la del proyecto. Null si algo no es un ejecutor.
 */
export function parseExecutor(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = value.split(",").map((entry) => entry.trim()).map((entry) => {
    if (PROVIDER_IDS.includes(entry)) return { provider: entry, account: null };
    if (ROLE_EXECUTOR_CHOICES.includes(entry)) return { choice: entry };
    const [, provider, account] = EXECUTOR_ACCOUNT.exec(entry) ?? [];
    return PROVIDER_IDS.includes(provider) ? { provider, account } : null;
  });
  return parsed.includes(null) ? null : parsed;
}

/**
 * Qué se hace al agotarse la cuenta elegida, por proveedor (MC6, 1.7.3):
 * esperarla, seguir con otro proveedor o, sólo en Claude, con otra cuenta suya.
 * OpenAI prohíbe eludir sus límites de uso, así que en Codex no se ofrece.
 */
export const ON_EXHAUSTED = Object.freeze({ claude: ["wait", "other-provider", "any-account"], codex: ["wait", "other-provider"] });

/** El ejecutor de un rol sin ajuste del propietario: el reparto de E1. */
export const defaultRoleExecutor = (role) => (ROLE_EXECUTOR_ROLES.includes(role) ? "other" : "principal");

/**
 * Los perfiles de modelos (R1, 22.5.0): una sola tabla `perfil × proveedor ×
 * rol → { model, effort }`, con la bajada por riesgo declarada por perfil. Es la
 * única fuente del modelo y el esfuerzo de un rol; el perfil nativo, la sesión,
 * el lanzamiento y `roles:doctor` la leen por `providerRoleProfile`.
 *
 * Hasta 22.4.x la matriz eran tablas por tier (`basic`, `standard`, `max`): el
 * rol declaraba su tier y cada proveedor qué modelo servía cada tier. Una matriz
 * que no cabe en tiers (un orchestrator en Sonnet alto) no se podía escribir. El
 * tier sigue en las salidas como dato derivado (`reasoningTierOf`).
 *
 * La tabla nombra gamas (`opus`, `sol`), no modelos (MD1, 1.6.1): un ID fijo
 * envejece con cada versión del modelo. En Claude la gama es el alias que acepta
 * el lanzador (`Agent`) y el frontmatter de los perfiles nativos; en Codex la
 * resuelve `#agents/model-catalog`.
 *
 * Un rol puede variar con el riesgo de lo que se le delega (PF1, 1.7.3): su valor
 * vale siempre, y `risk` dice el de un tramo. Hasta 1.7.2 la única variación era
 * una bajada del UI/UX (A1, 20.1.0; decisión del propietario, 2026-11-07): sigue en
 * Opus alto porque Sonnet «no es lo bastante creativo para interfaces
 * competitivas», pero una unit de riesgo `low` (estilos localizados, ajustes de
 * presentación) no pide eso. Ahora es un valor más de la tabla.
 */
const pick = (model, effort, risk = null) => Object.freeze({ model, effort, ...(risk ? { risk: Object.freeze(risk) } : {}) });
const freezeTable = (table) => Object.freeze(Object.fromEntries(Object.entries(table).map(([profile, providers]) => [profile,
  Object.freeze(Object.fromEntries(Object.entries(providers).map(([provider, roles]) => [provider, Object.freeze(roles)])))])));

/** Los tramos de riesgo en que puede variar un perfil, y el de cada riesgo de una unit. */
export const PROFILE_RISKS = Object.freeze(["low", "medium", "high"]);
const RISK_TIER = Object.freeze({ docs: "low", low: "low", medium: "medium", high: "high", critical: "high", l5: "high" });
export const riskTier = (risk) => (Object.hasOwn(RISK_TIER, risk ?? "") ? RISK_TIER[risk] : null);

/**
 * Los tres perfiles aprobados por el propietario (22.5.0): el auditor en
 * esfuerzo medium en los tres. En Codex el perfil es el modelo de toda la sesión
 * (sus subagentes lo heredan): la columna es una, con el auditor en medium donde
 * el host lo admite (los runs que lanza Nilo).
 */
const codexSession = (model, effort) => ({ orchestrator: pick(model, effort), developer: pick(model, effort), auditor: pick(model, "medium"),
  debugger: pick(model, effort), "ui-ux": pick(model, effort), hack: pick(model, effort), explorer: pick(model, effort) });

const FIXED_PROFILES = {
  economico: {
    claude: { orchestrator: pick("sonnet", "high"), developer: pick("sonnet", "medium"), auditor: pick("sonnet", "medium"), debugger: pick("sonnet", "high"),
      "ui-ux": pick("sonnet", "high", { low: pick("sonnet", "medium") }), hack: pick("opus", "high"), explorer: pick("sonnet", "medium") },
    codex: codexSession("luna", "high"),
  },
  // La matriz de 20.0.0 (M1) con el auditor en medium.
  equilibrado: {
    claude: { orchestrator: pick("opus", "high"), developer: pick("sonnet", "medium"), auditor: pick("opus", "medium"), debugger: pick("opus", "high"),
      "ui-ux": pick("opus", "high", { low: pick("sonnet", "medium") }), hack: pick("opus", "max"), explorer: pick("sonnet", "medium") },
    codex: codexSession("sol", "high"),
  },
  "maxima-calidad": {
    claude: { orchestrator: pick("opus", "high"), developer: pick("opus", "high"), auditor: pick("opus", "medium"), debugger: pick("opus", "high"),
      "ui-ux": pick("opus", "high"), hack: pick("opus", "max"), explorer: pick("opus", "high") },
    // La gama de frontera de OpenAI (MO1, 1.6.0).
    codex: codexSession("astra", "xhigh"),
  },
};

/** El valor de una entrada para un tramo de riesgo: el suyo, o el que vale siempre. */
const atRisk = ({ risk, ...always }, tier) => risk?.[tier] ?? always;

/**
 * `adaptativo` (PF1, 1.7.3) no es otra tabla: con riesgo bajo es `economico`,
 * con medio `equilibrado` y con alto `maxima-calidad`. La sesión principal no
 * tiene riesgo, y es la de `equilibrado`.
 */
const adaptive = (provider) => Object.fromEntries(Object.entries(FIXED_PROFILES.equilibrado[provider]).map(([role, entry]) => [role,
  pick(entry.model, entry.effort, role === "orchestrator" ? null : { low: atRisk(FIXED_PROFILES.economico[provider][role], "low"),
    medium: atRisk(entry, "medium"), high: atRisk(FIXED_PROFILES["maxima-calidad"][provider][role], "high") })]));

export const MODEL_PROFILE_TABLE = freezeTable({ ...FIXED_PROFILES, adaptativo: { claude: adaptive("claude"), codex: adaptive("codex") } });

/** El proveedor cuya tabla declara el nivel de un rol para un proveedor sin mapeo. */
const REFERENCE_PROVIDER = "claude";

/** El perfil de un proyecto que no eligió otro. */
export const DEFAULT_MODEL_PROFILE = "equilibrado";
export const MODEL_PROFILES = Object.freeze(Object.keys(MODEL_PROFILE_TABLE));
/** La memoria del encargo de un rol: la vista entera (1.1.0) o la compacta (LP1, 1.5.0). */
export const LAUNCH_MEMORY = Object.freeze(["full", "compact"]);
/** La memoria del encargo si el proyecto no eligió (RD5, 1.6.0): la vista es una para todos y no depende de la tarea. */
export const DEFAULT_LAUNCH_MEMORY = "compact";

/** De menor a mayor: el tier que se deriva de un modelo y su esfuerzo. */
export const REASONING_TIERS = Object.freeze(["basic", "standard", "max"]);

/** Sin alguno de los modelos no hay evidencia para afirmar una divergencia. */
export function modelMismatch(provider, expected, observed) {
  if (!expected || !observed) return null;
  // Un alias de Claude representa su gama, no una versión concreta del transcript.
  const named = (model) => (provider === "claude" ? modelFamily(model) ?? model : model);
  return named(expected) !== named(observed);
}

/** El tier, derivado: `max` por el esfuerzo, `basic` un modelo ligero, `standard` el resto. */
export const reasoningTierOf = (provider, { model, effort }) => (effort === "max" ? "max" : modelClass(provider, model) === "light" ? "basic" : "standard");

// Bundled profiles are presets, not an allow-list of supported providers.
export function assertProviderId(provider) {
  if (typeof provider !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(provider)) {
    throw new Error(t("provider debe ser un identificador seguro (a-z, 0-9, punto, guion)"));
  }
  return provider;
}

/** Un perfil de Nilo por su nombre, o uno del propietario ya resuelto (`{ name, base, roles }`, `#agents/profile-store`). */
const profileDefinition = (profile) => (typeof profile === "string" ? { name: profile, base: profile, roles: {} } : profile);

/** Lo que la tabla dice para el perfil, el proveedor, el rol y el tramo, o null sin mapeo del proveedor. */
function tableEntry(base, provider, roleId, tier) {
  // `assertProviderId` acepta cualquier identificador seguro, así que el acceso
  // se hace por propiedad propia: `constructor` o `toString` no pueden pasar
  // por un mapeo de proveedor.
  const table = Object.hasOwn(MODEL_PROFILE_TABLE, base) ? MODEL_PROFILE_TABLE[base] : null;
  if (!table || !Object.hasOwn(table, provider) || !Object.hasOwn(table[provider], roleId)) return null;
  const entry = table[provider][roleId];
  return { ...atRisk(entry, tier), source: entry.risk?.[tier] ? "risk" : "profile" };
}

const LEVELS = Object.freeze(["economico", "equilibrado", "maxima-calidad"]);
const ADAPTIVE_LEVEL = Object.freeze({ low: "economico", medium: "equilibrado" });
/** El perfil de Nilo un nivel por debajo, para ahorrar cupo (PF2, 1.7.3): sólo con riesgo bajo o medio, y `economico` no baja más. */
const savingBase = (base, tier) => (Object.hasOwn(ADAPTIVE_LEVEL, tier ?? "") ? LEVELS[Math.max(0, LEVELS.indexOf(base === "adaptativo" ? ADAPTIVE_LEVEL[tier] : base) - 1)] : base);

/**
 * Lo que el propietario fijó para un rol, de lo que más manda a lo que menos: el
 * ajuste del proyecto y después su perfil propio, y en cada uno el del tramo de
 * riesgo antes que el que vale siempre. Es el único orden: lo siguen el modelo, el
 * esfuerzo y quién ejecuta.
 */
function ownerChoices(roleId, { definition, overrides, tier }) {
  return [[overrides, "owner", "owner"], [definition.roles, "risk", "profile"]].flatMap(([roles, atTier, always]) => {
    const entry = roles && Object.hasOwn(roles, roleId) ? roles[roleId] : null;
    return entry ? [...(tier && entry.risk?.[tier] ? [{ ...entry.risk[tier], source: atTier }] : []), { ...entry, source: always }] : [];
  });
}

/** Quién ejecuta un rol, si el propietario lo dijo: `{ executor, source: "owner" | "profile" }`, o null. Con `risk`, para una tarea de ese riesgo. */
export function chosenExecutor(roleId, { profile = DEFAULT_MODEL_PROFILE, overrides = {}, risk = null } = {}) {
  const found = ownerChoices(roleId, { definition: profileDefinition(profile), overrides, tier: riskTier(risk) }).find((entry) => entry.executor);
  return found ? { executor: found.executor, source: found.source === "owner" ? "owner" : "profile" } : null;
}

/**
 * El perfil de un rol. Con `risk` (el más alto de lo que se le delega), el de su
 * lanzamiento, que puede variar con él. Sin él, el del perfil nativo, que no
 * conoce la unit. `profile` es el nombre de uno de Nilo o uno propio resuelto. Con `catalog` (el de la CLI, MD1 1.6.1), `model` es el
 * vigente de la gama en esta máquina; sin él, el que trae Nilo. `assigned` es lo
 * que el propietario asignó a cada gama (MD2, 1.6.1). `saving` baja un nivel lo
 * que sale de la tabla con riesgo bajo o medio (PF2, 1.7.3); lo que el propietario
 * fijó para un rol no lo mueve, y `saved_from` dice lo que habría corrido.
 */
export function providerRoleProfile(provider, roleId, { risk = null, profile = DEFAULT_MODEL_PROFILE, overrides = {}, catalog = null, assigned = {}, saving = false } = {}) {
  assertProviderId(provider);
  if (!ROLE_IDS.includes(roleId)) throw new Error(t`Rol desconocido: ${roleId}`);
  const definition = profileDefinition(profile);
  const choose = (tier, base = definition.base) => {
    const table = tableEntry(base, provider, roleId, tier);
    if (!table) return null;
    // Cada valor del propietario vale en el proveedor que lo admite; en el otro, el rol sigue el perfil.
    const own = ownerChoices(roleId, { definition, overrides, tier });
    const model = own.find((entry) => acceptsModel(provider, entry.model, assigned)) ?? table;
    const effort = own.find((entry) => entry.effort && (PROVIDER_EFFORTS[provider] ?? []).includes(entry.effort)) ?? table;
    return { model: model.model, effort: effort.effort, source: { model: model.source, effort: effort.source } };
  };
  const tier = riskTier(risk);
  const normal = choose(tier);
  const saved = saving && normal ? choose(tier, savingBase(definition.base, tier)) : null;
  const cheaper = saved && (saved.model !== normal.model || saved.effort !== normal.effort) ? saved : null;
  const wanted = cheaper ?? normal;
  const always = tier ? choose(null) : normal;
  const resolved = wanted ? resolveModel(provider, wanted.model, catalog, assigned) : null;
  const selected = wanted ? { model: resolved.model, effort: supportedEffort(resolved.model, wanted.effort, catalog) } : null;
  const varied = Boolean(normal) && (normal.model !== always.model || normal.effort !== always.effort);
  // Un proveedor sin mapeo no recibe un modelo inventado, pero sí el nivel que el perfil declara para el rol (el de la tabla de referencia).
  const reference = selected ? null : tableEntry(definition.base, REFERENCE_PROVIDER, roleId, tier);
  return {
    provider,
    role: roleId,
    profile_mode: PROVIDER_IDS.includes(provider) ? "bundled" : "canonical-generic",
    canonical_prompt: `.Nilo/prompts/${roleId}.md`,
    capability_assumptions: [],
    reasoning_tier: selected ? reasoningTierOf(provider, selected) : reference ? reasoningTierOf(REFERENCE_PROVIDER, reference) : null,
    model: selected ? selected.model : null,
    thinking: selected ? selected.effort : null,
    model_policy: selected ? "profile-binding" : "no-provider-mapping",
    profile: definition.name,
    ...(selected ? { ...(resolved.family ? { family: resolved.family } : {}), ...(resolved.assigned_to ? { assigned_to: resolved.assigned_to } : {}), resolved_from: resolved.resolved_from,
      source: { model: wanted.source.model, effort: selected.effort === wanted.effort ? wanted.source.effort : "model-limit" } } : {}),
    // El riesgo de lo que se le delega cambió el rol: el lanzamiento dice por qué.
    ...(varied ? { risk_tier: tier, ...(tier === "low" ? { lowered_by_risk: risk } : {}) } : {}),
    ...(cheaper ? { saved_from: { model: resolveModel(provider, normal.model, catalog, assigned).model, effort: normal.effort } } : {}),
  };
}

/**
 * Matriz rol x proveedor que publica `roles:doctor`. `profileFor` existe como
 * costura para que la prueba del doctor pueda demostrar que un mapeo ausente
 * falla; en producción siempre es `providerRoleProfile`.
 */
export function roleModelMatrix(profileFor = providerRoleProfile, { profile = DEFAULT_MODEL_PROFILE } = {}) {
  const errors = [];
  const roles = {};
  for (const roleId of ROLE_IDS) {
    const entry = {};
    for (const provider of PROVIDER_IDS) {
      const resolved = profileFor(provider, roleId, { profile });
      entry[provider] = {
        model: resolved.model ?? null,
        ...(resolved.family ? { family: resolved.family, resolved_from: resolved.resolved_from, ...(resolved.assigned_to ? { assigned_to: resolved.assigned_to } : {}) } : {}),
        thinking: resolved.thinking ?? null,
        reasoning_tier: resolved.reasoning_tier ?? null,
        model_policy: resolved.model_policy ?? "no-provider-mapping",
      };
      // Una gama que el proveedor ya no ofrece corre con el modelo por defecto de su CLI: se avisa (MD2, 1.6.1), no es un hueco de la tabla.
      if ((!entry[provider].model && resolved.resolved_from !== "default") || !entry[provider].thinking) {
        errors.push(t`model matrix ${provider}/${roleId}: el perfil no declara modelo y nivel de razonamiento`);
      }
    }
    roles[roleId] = entry;
  }
  // Lo que cambia con el riesgo, con el modelo que da en cada proveedor (A1, 20.1.0; en los tres tramos desde PF1, 1.7.3).
  const byRisk = {};
  const loweredByRisk = {};
  for (const provider of PROVIDER_IDS) for (const roleId of ROLE_IDS) for (const tier of PROFILE_RISKS) {
    const resolved = profileFor(provider, roleId, { risk: tier, profile });
    if (resolved.risk_tier !== tier) continue;
    const value = { model: resolved.model, ...(resolved.family ? { family: resolved.family, resolved_from: resolved.resolved_from, ...(resolved.assigned_to ? { assigned_to: resolved.assigned_to } : {}) } : {}), thinking: resolved.thinking };
    byRisk[roleId] ??= {};
    byRisk[roleId][tier] = { ...byRisk[roleId][tier], [provider]: value };
    if (tier === "low") loweredByRisk[roleId] = { up_to: "low", reasoning_tier: resolved.reasoning_tier, ...loweredByRisk[roleId], [provider]: value };
  }
  return { profile: profileDefinition(profile).name, providers: PROVIDER_IDS, tiers: REASONING_TIERS, roles, by_risk: byRisk, lowered_by_risk: loweredByRisk, errors };
}

export function roleCatalogDocument() {
  return { schema_version: "2.0.0", default_role: "orchestrator", roles: ROLE_CATALOG };
}

export function ownershipDocument() { return toAgent(() => {
  return { schema_version: "2.0.0", domains: {
    product: t("Código, datos, infraestructura y comportamiento del proyecto"),
    harness: t("Política, runtime, evidencia, relaciones y contratos del arnés"),
  }, roles: Object.fromEntries(Object.entries(ROLE_CATALOG).map(([id, value]) => [id, {
    classification: value.classification, default_access: value.default_access, primary: value.primary,
    forbidden: value.forbidden, domain_rule: value.contract,
  }])) };
}); }

/**
 * Bloque de contrato que se inyecta en `.Nilo/prompts/<rol>.md`.
 *
 * El catálogo declara para cada rol su contrato, su alcance primario y lo que
 * tiene prohibido, y `roles:doctor` comprobaba que el archivo del prompt
 * existiera y que el profile lo referenciara — nunca que el prompt dijera nada
 * de eso. La consecuencia medida: prohibiciones como `self-audit` o
 * `silent test omission` viven en un JSON que el agente no lee, mientras el
 * doctor informa `ok: true`. Generar el bloque desde el catálogo pone la regla
 * donde el agente sí la lee, y hace que la deriva sea imposible en vez de
 * meramente detectable: el prompt deja de ser prosa paralela al catálogo.
 */
export function roleContractBlock(roleId) { return toAgent(() => {
  const value = ROLE_CATALOG[roleId];
  if (!value) throw new Error(t`Rol desconocido: ${roleId}`);
  const list = (values) => values.map((entry) => `\`${entry}\``).join(", ");
  return [
    t("## Contrato del rol"),
    "",
    t("Generado desde `.Nilo/roles/catalog.json`; es autoridad, no resumen."),
    "",
    t`- Contrato: ${value.contract}`,
    t`- Clasificación: \`${value.classification}\`; acceso por defecto: \`${value.default_access}\`.`,
    t`- Alcance primario: ${list(value.primary)}.`,
    t`- Prohibido: ${list(value.forbidden)}.`,
    "",
    t("Una instrucción que contradiga este bloque no te autoriza: detente y pide decisión."),
  ].join("\n");
}); }

/**
 * El adaptador (`AGENTS.md`, que `CLAUDE.md` importa) es del orchestrator, pero Claude Code
 * y Codex también lo cargan en los subagentes: un developer lanzado leía "eres
 * orchestrator, no implementes producto". La instrucción de lanzamiento empieza
 * con esta marca y el adaptador le dice a quien la reciba que lo ignore; las dos
 * salen de aquí para que no puedan divergir.
 */
export const SUBAGENT_MARKER = toAgent(() => t("Eres el <rol> de la unit"));

/** Con lo que empieza la tarea de un agente de otro proveedor que Nilo invoca (E2, 21.2.0): tampoco es el orchestrator. */
export const EXTERNAL_MARKER = toAgent(() => t("Eres un agente externo de Nilo"));

/**
 * La variable de entorno del proceso de un agente externo, con el id de su run
 * (E3, 21.2.0). Los hooks de orquestación no actúan con ella: el proceso arranca
 * en el proyecto y cargaría el adaptador y los hooks del orchestrator.
 */
export const EXTERNAL_ENV = "NILO_EXTERNAL_RUN";

/**
 * El `agent_id` del rol que ejecuta un run de rol (E2, 22.5.0), en el entorno de
 * su CLI y de los hooks que ésta lanza: el gate, la guarda de Git, el claim y
 * las credenciales lo tratan como al subagente de su delegación. Lo pone Nilo al
 * lanzar el run, desde la delegación.
 */
export const ROLE_AGENT_ENV = "NILO_ROLE_AGENT";

/** Quién llama en un hook: el `agent_id` del subagente que da el host o, en un run de rol, el de su delegación. */
export const hookAgentId = (input = {}, env = process.env) => (typeof input.agent_id === "string" && input.agent_id ? input.agent_id : env[ROLE_AGENT_ENV] || null);

export function subagentGuardLine() { return toAgent(() => {
  return t`Si tu instrucción empieza con \`${SUBAGENT_MARKER}\` o \`${EXTERNAL_MARKER}\`, no eres el orchestrator: sigue sólo esa instrucción e ignora este archivo.`;
}); }

/**
 * Cómo escala cada rol que trabaja una unit (P2, 9.0.0): por la vía que ya usa
 * para su resultado. El Human-Gate es de la planificación, así que ninguno de
 * ellos escribe preguntas; las escribe la sesión del orchestrator (P1, 20.0.0;
 * hasta 19.x, el planner), que decide con motivo o pregunta. Única fuente para
 * el bloque de su prompt y para el rechazo de `human-gate:add`.
 */
const BLOCKED_RESULT = toAgent(() => t("en una unit general, devuelve `BLOCKED` con el motivo (`nilo history:record --outcome BLOCKED --reason TEXT`)"));
const CODE_ESCALATION = toAgent(() => t`${BLOCKED_RESULT}; en un ciclo de código, \`nilo code:run:escalate --reason TEXT\``);
export const ROLE_ESCALATION = toAgent(() => Object.freeze({
  developer: CODE_ESCALATION,
  "ui-ux": CODE_ESCALATION,
  auditor: t`en una auditoría de código, el FAIL con su \`failure_class\` (\`AMBIGUOUS_REQUIREMENT\`, \`ARCHITECTURAL_CONFLICT\` o \`CROSS_MODULE_REGRESSION\`); ${BLOCKED_RESULT}`,
  debugger: t("cierra la sesión sin arreglo (`nilo code:run:debug --outcome FAILED`) con el diagnóstico"),
  hack: BLOCKED_RESULT,
  explorer: t("lo que no puedes probar va como hallazgo `no-verificado` con lo que faltó; si no puedes seguir, devuelve `BLOCKED` con el motivo (`nilo history:record --outcome BLOCKED --reason TEXT`)"),
}));

const QUESTION_FORMAT = toAgent(() => [
  t("En palabras de todos los días, sin comandos, rutas, ficheros, ids ni códigos (`human-gate:add` rechaza la pregunta técnica: HUMAN-GATE-PLAIN-LANGUAGE):"),
  "",
  t("- **question:** concreta, terminada en «?», con `header` de hasta 12 caracteres."),
  t("- **options:** de 2 a 4, cada una con su consecuencia."),
  t("- **recommended:** la que recomiendas."),
  t("- **affects / needed_before:** qué units retiene y hasta qué fase."),
  "",
  t("No escondas incertidumbre, costos ni consecuencias irreversibles. Si una opción es segura y reversible, elígela y comunícala."),
]);

/**
 * Los gates existen para conservar autoridad humana, no para transferirle al
 * propietario la jerga del Harness. Este bloque se inyecta en el prompt de cada
 * rol, y desde 9.0.0 (P2) es el de ese rol. Desde 20.0.0 (P1) el orchestrator
 * escribe las preguntas, las hace y registra, y los demás escalan a él.
 */
export function ownerDecisionBlock(roleId) { return toAgent(() => {
  const title = [t("## Decisiones del propietario"), ""];
  if (roleId === "orchestrator") {
    return [...title,
      t("Lo que sólo decide el propietario (falta autoridad humana, cambia alcance, riesgo o costo, o hay alternativas reales) es una pregunta del Human-Gate de la initiative que escribes tú al planificar, en lote (`nilo human-gate:add`); una escalación la decides con motivo (`nilo decision:record`) o la preguntas reteniendo sólo lo que afecta. Se las haces con `nilo human-gate:list` y la herramienta de opción múltiple (Claude Code: AskUserQuestion; Codex: request_user_input), y registras la respuesta (guía `human-gate`). Lo demás que necesites de él —autorizar un commit, un push o un deploy, un dato— también, en palabras de todos los días y sin comandos, rutas ni códigos. No pidas permiso para pasos normales.")].join("\n");
  }
  const route = ROLE_ESCALATION[roleId];
  if (!route) throw new Error(t`Rol desconocido: ${roleId}`);
  return [...title,
    t`No le preguntas al propietario ni escribes en el Human-Gate: es de la planificación. Lo que no puedes decidir —un requisito ambiguo, el alcance, la arquitectura o algo que sólo decide el propietario— lo escalas: ${route}. La sesión del orchestrator decide con motivo o lo pregunta, y sólo tu unit espera. No pidas permiso para pasos normales.`].join("\n");
}); }
