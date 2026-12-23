import { availableParallelism } from "node:os";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic, sha256 } from "#core/json";
import { harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { recordStage } from "#runtime/timing-ledger";
import { readHarnessConfig } from "#install/install";
import { DEFAULT_CLAIM_TTL_SECONDS } from "#work/claims";
import { readLiveClaims } from "#work/claim-liveness";
import { listDelegations } from "#agents/delegation-store";
import { listExternalRuns, STALE_AFTER_MS } from "#agents/external-runs";
import { activePauses, providerAccount } from "#agents/external-providers";
import { modelClass } from "#agents/model-catalog";
import { PROVIDER_IDS } from "#agents/roles";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { budgetStatus, describeBudget } from "#runtime/usage-budget";

/**
 * La admisión de un agente más (A3, 20.1.0; N2, 22.4.1; C1, 22.5.0), en un
 * solo sitio: la leen `delegation:add` (bajo el candado `control`, antes de
 * escribir), `external:run` y `next` y su lote (en lectura, descontando lo que
 * ya proponen). En #92 varias delegaciones Opus en paralelo agotaron el límite
 * de la cuenta y cada una esperó al resto.
 *
 * Lo que cuenta:
 * - todos los subagentes vivos por proveedor, de cualquier clase (CO1, 1.5.0):
 *   el supuesto «el coste lo ponen los modelos pesados» dejó de valer cuando un
 *   perfil pone roles en Sonnet, y seis Sonnet a la vez agotan la cuenta igual;
 * - dentro de ellos, los de clase pesada (Opus en Claude), con su sub-tope. Un
 *   modelo sin clase (`unknown`, L1) cuenta como pesado: sin saberlo, se cuida
 *   la cuenta. Los vivos son los `DISPATCHED` con su claim vigente y los
 *   `PREPARED` cuya preparación no venció;
 * - los runs externos vivos de cada cuenta (MC6, 1.7.3; hasta 1.7.2, de cada
 *   proveedor: dos cuentas compartían los huecos de una), de rol (E2) y de
 *   capacidad, con latido reciente; una pausa del proveedor cierra su admisión hasta su vuelta;
 * - los procesos de CLI que Nilo arranca en la máquina, que no pasan de lo que
 *   ésta expone (`os.availableParallelism()`), con margen;
 * - en una sesión desatendida, el presupuesto de consumo del proveedor
 *   (`agent_runtime.budget`, CO2 1.5.0): al llegar a su corte no entra nada más
 *   de ese proveedor hasta que lo antiguo sale de la ventana.
 *
 * Los límites son `agent_runtime.limits` (`<proveedor>.subagents`, 4 por
 * defecto; `<proveedor>.heavy`, 4; `<proveedor>.external_runs`, 2; y
 * `unattended_batch`, las units que una sesión desatendida lanza a la vez, 2;
 * 0 desactiva cada límite). Hasta
 * 22.4.x eran un solo `max_parallel_opus`; `upgrade` lo lleva a
 * `limits.claude.heavy` y deja de leerse. Lo que no se puede leer deja los
 * límites seguros (los de por defecto) y lo dice.
 */

export const DEFAULT_LIMITS = Object.freeze({ subagents: 4, heavy: 4, external_runs: 2 });
/** Las units que una sesión desatendida lanza a la vez (CO1, 1.5.0); 0, sin tope. */
export const DEFAULT_UNATTENDED_BATCH = 2;
const PROVIDER_LIMIT_KEYS = Object.keys(DEFAULT_LIMITS);

/** ¿Es `model` de clase pesada en `provider`? */
export function heavyModel(provider, model) {
  return modelClass(provider, model) === "heavy";
}

/** ¿Cuenta como pesado para la admisión? Lo pesado y lo que no tiene clase. */
const countsHeavy = (provider, model) => modelClass(provider, model) !== "light";

/**
 * ¿Retiene todavía su sitio una delegación preparada? Lo que dura un claim
 * (`DEFAULT_CLAIM_TTL_SECONDS`): pasado ese plazo sin confirmarse, la
 * preparación se da por abandonada, deja de contar y `next` propone resolverla.
 */
export function preparationLive(delegation, at = Date.now()) {
  return delegation.status === "PREPARED" && Date.parse(delegation.prepared_at) + DEFAULT_CLAIM_TTL_SECONDS * 1000 > at;
}

const countLimit = (value) => Number.isInteger(value) && value >= 0;

/** Los problemas de `agent_runtime.limits` (vacío si es válido). */
export function limitsProblems(limits) {
  if (limits === undefined) return [];
  const shape = `limits es { unattended_batch?, <proveedor>: { ${PROVIDER_LIMIT_KEYS.map((key) => `${key}?`).join(", ")} } }`;
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) return [shape];
  const problems = [];
  for (const [provider, entry] of Object.entries(limits)) {
    if (provider === "unattended_batch") {
      if (!countLimit(entry)) problems.push("limits.unattended_batch es un entero mayor o igual que 0 (0 desactiva el tope)");
      continue;
    }
    if (!PROVIDER_IDS.includes(provider) && provider !== "gemini") { problems.push(`limits.${provider}: no es un proveedor`); continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { problems.push(`limits.${provider} es { ${PROVIDER_LIMIT_KEYS.map((key) => `${key}?`).join(", ")} }`); continue; }
    for (const [key, value] of Object.entries(entry)) {
      if (!Object.hasOwn(DEFAULT_LIMITS, key)) problems.push(`limits.${provider}.${key}: sólo ${PROVIDER_LIMIT_KEYS.join(", ")}`);
      else if (!countLimit(value)) problems.push(`limits.${provider}.${key} es un entero mayor o igual que 0 (0 desactiva el límite)`);
    }
  }
  return problems;
}

/** Los límites del proyecto, con los de por defecto donde no dijo nada. */
async function projectLimits(root) {
  const config = await readHarnessConfig(root).catch(() => null);
  const limits = config?.agent_runtime?.limits;
  const problems = config ? limitsProblems(limits) : ["no se pudo leer .Nilo/config.json"];
  const of = (provider, key) => (!problems.length && Number.isInteger(limits?.[provider]?.[key]) ? limits[provider][key] : DEFAULT_LIMITS[key]);
  const unattendedBatch = !problems.length && countLimit(limits?.unattended_batch) ? limits.unattended_batch : DEFAULT_UNATTENDED_BATCH;
  return { of, unattendedBatch, ...(problems.length ? { fallback: `límites seguros por defecto: ${problems.join("; ")}` } : {}) };
}

/** Cuántos procesos de CLI deja correr la máquina a la vez: la mitad de lo que expone, al menos uno. */
export function localProcessLimit(parallelism = availableParallelism()) {
  return Math.max(1, Math.floor((Number.isFinite(parallelism) ? parallelism : 1) / 2));
}

/**
 * Lo que hay vivo y los límites, medido ahora. Sólo lee: se puede medir bajo el
 * candado `control`.
 */
export async function admissionCapacity(root, at = Date.now(), { parallelism = availableParallelism(), unattended = Boolean(process.env[UNATTENDED_ENV]) } = {}) {
  const limits = await projectLimits(root);
  const holders = new Set((await readLiveClaims(root, at)).map((claim) => claim.owner));
  const heavyLive = new Map(PROVIDER_IDS.map((provider) => [provider, new Map()]));
  const allLive = new Map(PROVIDER_IDS.map((provider) => [provider, new Map()]));
  for (const delegation of await listDelegations(root, { includeArchived: false })) {
    if (delegation.executor?.surface === "external-cli") continue;
    const dispatched = delegation.status === "DISPATCHED" && holders.has(delegation.agent_id);
    if (!dispatched && !preparationLive(delegation, at)) continue;
    const provider = delegation.role_profile?.provider ?? "claude";
    if (!heavyLive.has(provider)) continue;
    const entry = { agent_id: delegation.agent_id, role: delegation.to_role, target: delegation.block ?? delegation.work_item_id,
      status: delegation.status, ...(modelClass(provider, delegation.model) === "unknown" ? { unknown_model: true } : {}) };
    // Un mismo agente cuenta una vez: su delegación despachada pesa más que una preparación.
    const buckets = [allLive.get(provider), ...(countsHeavy(provider, delegation.model) ? [heavyLive.get(provider)] : [])];
    for (const live of buckets) if (live.get(delegation.agent_id)?.status !== "DISPATCHED") live.set(delegation.agent_id, entry);
  }
  const running = (await listExternalRuns(root, {}, { now: at, includeArchived: false })).filter((run) => run.status === "RUNNING"
    && at - Date.parse(run.heartbeat_at ?? run.started_at) < STALE_AFTER_MS);
  // Un run de rol admitido cuenta desde que su delegación se escribe bajo el candado, antes de tener run: dos a la vez no pasan.
  // Una sola vez: entre que su run se escribe y la delegación pasa a DISPATCHED, el run ya la cuenta.
  const withRun = new Set(running.map((run) => run.role_run?.delegation_id).filter(Boolean));
  const preparedRoleRuns = (await listDelegations(root, { includeArchived: false })).filter((delegation) => delegation.executor?.surface === "external-cli" && preparationLive(delegation, at)
    && !withRun.has(delegation.delegation_id))
    .map((delegation) => ({ run_id: `(preparada ${delegation.delegation_id})`, provider: delegation.executor.provider, account: delegation.executor.account ?? null, role_run: { role: delegation.to_role }, work_item_id: delegation.work_item_id }));
  const runs = [...running, ...preparedRoleRuns];
  const pauses = await activePauses(root, { now: at });
  const bucketsOf = (map, key) => Object.fromEntries([...map.entries()].map(([provider, live]) => {
    const limit = limits.of(provider, key);
    const entries = [...live.values()].sort((left, right) => left.agent_id.localeCompare(right.agent_id));
    return [provider, { limit, live: entries, free: limit === 0 ? Infinity : Math.max(0, limit - entries.length) }];
  }));
  const heavy = bucketsOf(heavyLive, "heavy");
  const subagents = bucketsOf(allLive, "subagents");
  // Un run sin cuenta apuntada es de la que usa el proyecto.
  const own = Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async (provider) => [provider, await providerAccount(root, provider)])));
  const external = Object.fromEntries([...new Set([...PROVIDER_IDS, ...runs.map((run) => run.provider)])].map((provider) => {
    const limit = limits.of(provider, "external_runs");
    const live = runs.filter((run) => run.provider === provider).map((run) => ({ run_id: run.run_id, account: run.account ?? own[provider] ?? null, role: run.role_run?.role ?? null, unit: run.work_item_id ?? null }));
    return [provider, { limit, live, free: limit === 0 ? Infinity : Math.max(0, limit - live.length), pauses: pauses.filter((pause) => pause.provider === provider) }];
  }));
  const local = { limit: localProcessLimit(parallelism), live: runs.length };
  // El presupuesto sólo gobierna lo desatendido: lo que lanza el propietario lo decide él.
  const budget = {};
  if (unattended) {
    for (const provider of new Set([...PROVIDER_IDS, ...Object.keys(external)])) {
      const status = await budgetStatus(root, provider, { now: at, live: (subagents[provider]?.live.length ?? 0) + (external[provider]?.live.length ?? 0) });
      if (status) budget[provider] = status;
    }
  }
  return { heavy, subagents, external, local, budget, unattended_batch: limits.unattendedBatch, ...(limits.fallback ? { fallback: limits.fallback } : {}) };
}

/** Los subagentes pesados vivos de un proveedor, como se nombran en un rechazo o en la espera de `next`. */
export function describeLive(verdict) {
  return (verdict.live ?? []).map((entry) => entry.agent_id
    ? `${entry.agent_id} (${entry.role} de ${entry.target}${entry.status === "PREPARED" ? ", preparada" : ""}${entry.unknown_model ? ", modelo sin clase: cuenta como pesado" : ""})`
    : `${entry.run_id}${entry.role ? ` (${entry.role} de ${entry.unit})` : entry.unit ? ` (de ${entry.unit})` : ""}`).join(", ");
}

/**
 * La decisión de admitir un agente más sobre una medición: un subagente con
 * `model` en `provider` (`kind: "subagent"`), o un run externo de `provider`
 * con su `account` (`kind: "external-run"`). Volver a delegar al mismo agente
 * vivo no suma otro; `reserved` descuenta lo que quien pregunta ya propone en
 * el mismo paso: un número, o `{ subagents, heavy, external }` por tope. Un
 * rechazo dice por qué y qué tope lo llenó (`cap`); una espera por pausa,
 * hasta cuándo. `waiting` es la pausa que el reparto decidió esperar (MC6).
 */
export function admission(capacity, { kind = "subagent", provider, model = null, account = null, agentId = null, reserved = 0, waiting = null }) {
  const fallback = capacity.fallback ? { fallback: capacity.fallback } : {};
  const budget = capacity.budget?.[provider];
  const alreadyLive = agentId && (capacity.subagents?.[provider]?.live ?? []).some((entry) => entry.agent_id === agentId);
  if (budget?.reached && !alreadyLive) {
    return { kind, heavy: false, cap: "budget", admitted: false, free: 0, budget, until: budget.reopens_at, live: [], why: describeBudget(budget), ...fallback };
  }
  if (kind === "external-run") {
    const bucket = capacity.external[provider] ?? { limit: DEFAULT_LIMITS.external_runs, live: [], free: DEFAULT_LIMITS.external_runs, pauses: [] };
    const live = account ? bucket.live.filter((entry) => entry.account === account) : bucket.live;
    const base = { kind, heavy: false, provider, account, limit: bucket.limit, live, ...fallback };
    const pause = waiting ?? bucket.pauses.find((entry) => !account || entry.account === account) ?? null;
    if (pause) return { ...base, admitted: false, free: 0, pause, until: pause.until ?? null, why: `${provider} (${pause.account ?? account}) está en pausa por ${pause.reason}${pause.until ? ` hasta ${pause.until}` : ""}` };
    const reservedRuns = typeof reserved === "number" ? reserved : reserved.external ?? 0;
    const ownReserved = typeof reserved === "number" || !reserved.accounts ? reservedRuns : reserved.accounts[`${provider}:${account}`] ?? 0;
    const free = bucket.limit === 0 ? Infinity : Math.max(0, bucket.limit - live.length - ownReserved);
    if (free <= 0) return { ...base, admitted: false, free, why: `hay ${live.length} runs de ${provider} vivos y el límite es ${bucket.limit}${account ? ` por cuenta, en ${account}` : ""} (agent_runtime.limits.${provider}.external_runs): ${describeLive(base)}` };
    if (capacity.local.live + reservedRuns >= capacity.local.limit) {
      return { ...base, admitted: false, free: 0, why: `la máquina ya corre ${capacity.local.live} procesos de CLI de Nilo y deja ${capacity.local.limit} (la mitad de sus núcleos)` };
    }
    return { ...base, admitted: true, free, why: null };
  }
  const emptyBucket = (key) => ({ limit: DEFAULT_LIMITS[key], live: [], free: DEFAULT_LIMITS[key] });
  const all = capacity.subagents?.[provider] ?? emptyBucket("subagents");
  const bucket = capacity.heavy[provider] ?? emptyBucket("heavy");
  const counts = countsHeavy(provider, model);
  const reservedAll = typeof reserved === "number" ? reserved : reserved.subagents ?? 0;
  const reservedHeavy = typeof reserved === "number" ? reserved : reserved.heavy ?? 0;
  const base = { kind, heavy: counts, limit: bucket.limit, live: bucket.live, ...fallback };
  // Volver a delegar al mismo agente vivo no suma otro, en ningún tope.
  if (agentId && all.live.some((entry) => entry.agent_id === agentId)) return { ...base, admitted: true, free: bucket.free, why: null };
  // Todos los subagentes vivos, de cualquier clase (CO1, 1.5.0): primero el tope de la cuenta entera.
  const freeAll = Math.max(0, all.free - reservedAll);
  if (freeAll <= 0) {
    return { ...base, cap: "subagents", limit: all.limit, live: all.live, admitted: false, free: 0,
      why: `hay ${all.live.length} subagentes de ${provider} vivos y el límite es ${all.limit} (agent_runtime.limits.${provider}.subagents)${all.live.length ? `: ${describeLive({ live: all.live })}` : ""}` };
  }
  if (!counts) return { ...base, admitted: true, free: Math.min(freeAll, bucket.free), why: null };
  if (agentId && bucket.live.some((entry) => entry.agent_id === agentId)) return { ...base, admitted: true, free: bucket.free, why: null };
  const free = Math.max(0, bucket.free - reservedHeavy);
  const unknown = modelClass(provider, model) === "unknown" ? `; el modelo ${model ?? "heredado"} no tiene clase y cuenta como pesado` : "";
  return { ...base, ...(free > 0 ? {} : { cap: "heavy" }), admitted: free > 0, free,
    why: free > 0 ? null : `hay ${bucket.live.length} subagentes pesados de ${provider} vivos y el límite es ${bucket.limit} (agent_runtime.limits.${provider}.heavy): ${describeLive(base)}${unknown}` };
}

/** Intento real de admisión. Las decisiones de next siguen usando admission (sólo lectura). */
export async function admitDelegation(root, options) {
  // Lo que lanza Nilo sin que nadie lo pida cuenta contra el presupuesto aunque la sesión sea atendida (VF5, 1.7.0).
  const verdict = admission(await admissionCapacity(root, Date.now(), options.unattended ? { unattended: true } : {}), options);
  const { provider, account = null, kind = "subagent", agentId = null, unit = null, block = null, initiative = null } = options;
  const key = sha256({ provider, account, kind, agentId, unit, block, initiative });
  const path = join(harnessPaths(root).runtime, "metrics", "admission", `${key}.json`);
  await withLock(harnessPaths(root).locks, "admission-timing", async () => {
    const previous = await readJson(path).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const now = new Date().toISOString();
    if (!verdict.admitted && !verdict.pause && !previous) {
      const stage = { id: `admission:${randomUUID()}`, kind: "wait-capacity", source: "admission", provider, account,
        unit, block, initiative, agent_id: agentId, started_at: now, ended_at: null, outcome: "WAITING", evidence: verdict.live };
      await recordStage(root, stage);
      await writeJsonAtomic(path, stage);
    } else if (previous && (verdict.admitted || verdict.pause)) {
      await recordStage(root, { ...previous, ended_at: now, outcome: verdict.admitted ? "ADMITTED" : "PROVIDER_PAUSED" });
      await rm(path);
    }
  });
  return verdict;
}
