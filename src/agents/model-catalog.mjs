import { readFile } from "node:fs/promises";
import { codexHome } from "#agents/codex-rollout";
import { join } from "node:path";
import { scopedRead } from "#core/read-scope";
import { either, t } from "#core/texts";

/**
 * Las gamas de modelos de cada proveedor y qué modelo es hoy cada una (MD1,
 * 1.6.1). La gama es lo que decide el propietario y no caduca; el modelo
 * concreto es un dato del proveedor y cambia solo:
 *
 * - En Claude la gama es el alias (`opus`) y la resuelve su CLI.
 * - En Codex la resuelve Nilo con el catálogo que la CLI de Codex mantiene en
 *   su carpeta (`models_cache.json`): el visible de mayor prioridad de la gama.
 *   Si ese catálogo falta o no se entiende, vale `bundled`, el vigente al
 *   publicar esta versión de Nilo.
 *
 * El nombre de la gama también es del proveedor (MD2, 1.6.1): si cambia o llega
 * una nueva, el propietario la asigna en `agent_runtime.models.<proveedor>.<gama>`
 * a otra gama o a un modelo concreto, y eso gana a todo lo demás.
 *
 * Hasta 1.6.0 la tabla de perfiles guardaba el id de Codex y cada modelo nuevo
 * pedía una versión de Nilo. La clase (L1, 22.4.1) es de la gama: `heavy` cuenta
 * para el tope de subagentes pesados, `light` no; fuera de estas, `unknown`.
 */
export const MODEL_FAMILIES = Object.freeze({
  claude: Object.freeze({ opus: Object.freeze({ class: "heavy" }), sonnet: Object.freeze({ class: "light" }), haiku: Object.freeze({ class: "light" }),
    fable: Object.freeze({ class: "heavy" }) }),
  codex: Object.freeze({ astra: Object.freeze({ class: "heavy", bundled: "gpt-6.3-astra" }), sol: Object.freeze({ class: "heavy", bundled: "gpt-6.2-sol" }),
    terra: Object.freeze({ class: "light", bundled: "gpt-6.1-terra" }), luna: Object.freeze({ class: "light", bundled: "gpt-6-luna" }) }),
});

/** Los proveedores donde un rol admite también un modelo concreto: el lanzador de Claude sólo admite sus alias. */
const PINNABLE_PROVIDERS = Object.freeze(["codex"]);

/** Los esfuerzos que admite cada proveedor (P1, 22.5.0): contra ellos se valida un ajuste por rol. */
export const PROVIDER_EFFORTS = Object.freeze({
  claude: Object.freeze(["low", "medium", "high", "max"]),
  codex: Object.freeze(["low", "medium", "high", "xhigh"]),
});

/** De menor a mayor, en los dos proveedores. */
const EFFORT_ORDER = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const familiesOf = (provider) => (Object.hasOwn(MODEL_FAMILIES, provider) ? MODEL_FAMILIES[provider] : {});
export const providerFamilies = (provider) => Object.keys(familiesOf(provider));

/** El nombre del fabricante no es una gama. */
const VENDOR_WORDS = Object.freeze(["gpt", "claude"]);

/**
 * La gama que nombra un modelo: su única palabra que no es del fabricante ni
 * lleva cifras (`gpt-6.2-sol`, `claude-opus-5-5`, `sol-7`, `opus[1m]`). Con dos
 * (`gpt-7-sol-mini`) es una variante, no la gama; sin ninguna, `null`.
 */
export function modelFamily(model) {
  if (typeof model !== "string") return null;
  const words = model.replace(/\[[^\]]*\]$/, "").split(/[-_.]/).filter((word) => /^[a-z]+$/i.test(word) && !VENDOR_WORDS.includes(word));
  return words.length === 1 ? words[0] : null;
}

/** La clase de `model` en `provider`: la de su gama, o `unknown`. */
export function modelClass(provider, model) {
  const families = familiesOf(provider);
  const family = modelFamily(model);
  return family !== null && Object.hasOwn(families, family) ? families[family].class : "unknown";
}

/** A qué asignó el propietario la gama `family` de `provider`, o null. */
const assignedModel = (assigned, provider, family) => {
  const own = assigned && Object.hasOwn(assigned, provider) ? assigned[provider] : null;
  return own && typeof own === "object" && Object.hasOwn(own, family) ? own[family] : null;
};

/** ¿Admite `provider` este modelo en un ajuste por rol? Una de sus gamas, también las que declaró el propietario, o, donde se puede fijar, un modelo concreto de ellas. */
export function acceptsModel(provider, model, assigned = {}) {
  if (typeof model !== "string") return false;
  const known = (family) => Object.hasOwn(familiesOf(provider), family) || assignedModel(assigned, provider, family) !== null;
  if (known(model)) return true;
  const family = modelFamily(model);
  return PINNABLE_PROVIDERS.includes(provider) && family !== null && known(family);
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Los problemas de `agent_runtime.models`, sin mirar el catálogo: la config vale lo mismo en cualquier máquina. */
export function assignedModelProblems(models) {
  if (models === undefined) return [];
  if (!isRecord(models)) return [t("models es un objeto { <proveedor>: { <gama>: <modelo> } }")];
  const providers = Object.keys(MODEL_FAMILIES);
  return Object.entries(models).flatMap(([provider, families]) => {
    if (!providers.includes(provider)) return [t`models.${provider}: no es un proveedor (${providers.join(", ")})`];
    if (!isRecord(families)) return [t`models.${provider} es { <gama>: <modelo> }`];
    return Object.entries(families).flatMap(([family, model]) => {
      const owner = providers.find((other) => other !== provider && Object.hasOwn(MODEL_FAMILIES[other], family));
      if (owner) return [t`models.${provider}.${family}: es una gama de ${owner}`];
      if (modelFamily(family) !== family) return [t`models.${provider}.${family}: el nombre de una gama es una sola palabra, como ${providerFamilies(provider)[0]}`];
      const pinnable = PINNABLE_PROVIDERS.includes(provider);
      if (typeof model === "string" && (modelFamily(model) === model || (pinnable && /^[a-z0-9][\w.:-]*$/i.test(model)))) return [];
      return [t`models.${provider}.${family}: ${JSON.stringify(model)} no es ${either(pinnable, "una gama ni un modelo", "un alias de Claude (una sola palabra, como opus)")}`];
    });
  });
}

/** Un modelo del catálogo de Codex, o null si la entrada no se entiende. */
function catalogEntry(entry) {
  if (!entry || typeof entry.slug !== "string" || !entry.slug) return null;
  const efforts = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels.map((level) => level?.effort).filter((effort) => EFFORT_ORDER.includes(effort)) : [];
  return Object.freeze({ id: entry.slug, family: modelFamily(entry.slug), visible: entry.visibility === "list", priority: Number.isFinite(entry.priority) ? entry.priority : Infinity, efforts: Object.freeze(efforts),
    // El relevo que el propio proveedor declara para un modelo que se retira.
    successor: typeof entry.upgrade?.model === "string" ? entry.upgrade.model : null, retires_at: typeof entry.upgrade?.retirement_at === "string" ? entry.upgrade.retirement_at : null });
}

/**
 * El catálogo que la CLI de `provider` mantiene, o `null` si no hay ninguno que
 * se entienda. Es un fichero interno de Codex: que falte o cambie de forma no es
 * un error de Nilo, y quien resuelve dice con qué resolvió.
 */
export async function readModelCatalog(provider, { env = process.env } = {}) {
  if (provider !== "codex") return null;
  const path = join(codexHome(env), "models_cache.json");
  return scopedRead(`model-catalog:${path}`, async () => {
    let models;
    try { models = JSON.parse(await readFile(path, "utf8"))?.models; } catch { return null; }
    const entries = Array.isArray(models) ? models.map(catalogEntry).filter(Boolean) : [];
    return entries.length ? Object.freeze({ models: Object.freeze(entries) }) : null;
  });
}

/** Los modelos visibles del catálogo, de mayor a menor prioridad: los de `family` si se da. */
export const visibleModels = (catalog, family = null) => (catalog?.models ?? []).filter((entry) => entry.visible && (family === null || entry.family === family))
  .sort((left, right) => left.priority - right.priority);

/** El relevo declarado de una gama que ya no se ofrece, si el catálogo lo trae. */
function familySuccessor(catalog, family) {
  const listed = new Set(catalog.models.map((entry) => entry.id));
  return catalog.models.filter((entry) => entry.family === family && listed.has(entry.successor)).sort((left, right) => left.priority - right.priority)[0]?.successor ?? null;
}

/**
 * El modelo con que se lanza `name` (una gama o un modelo concreto) y de dónde sale:
 * - `assigned`: el propietario asignó la gama a otro nombre.
 * - `pinned`: fijó ese modelo en el rol.
 * - `alias`: lo resuelve la CLI (Claude).
 * - `catalog`: el vigente de la gama según la CLI; `bundled`, el que trae Nilo si no hay catálogo.
 * - `successor`: la gama ya no se ofrece y el proveedor declara su relevo.
 * - `default`: ya no se ofrece ni tiene relevo; `model` es null y corre el modelo por defecto de la CLI.
 */
export function resolveModel(provider, name, catalog = null, assigned = {}) {
  const own = assignedModel(assigned, provider, name);
  if (own !== null) {
    const followed = provider === "codex" && modelFamily(own) === own ? visibleModels(catalog, own)[0]?.id ?? null : own;
    return { model: followed, family: name, assigned_to: own, resolved_from: followed ? "assigned" : "default" };
  }
  const families = familiesOf(provider);
  if (!Object.hasOwn(families, name)) return { model: name, resolved_from: "pinned" };
  const { bundled } = families[name];
  if (!bundled) return { model: name, resolved_from: "alias" };
  const [current] = visibleModels(catalog, name);
  if (current) return { model: current.id, family: name, resolved_from: "catalog" };
  if (!catalog || catalog.models.some((entry) => entry.id === bundled && !entry.successor)) return { model: bundled, family: name, resolved_from: "bundled" };
  const successor = familySuccessor(catalog, name);
  return { model: successor, family: name, resolved_from: successor ? "successor" : "default" };
}

/**
 * Lo que el catálogo dice de un modelo en uso y el propietario debe saber, o
 * null: `family-missing` (la gama ya no se ofrece), `model-retiring` (se retira)
 * o `model-unlisted` (un modelo fijado o asignado que no está en el catálogo).
 */
export function modelNotice({ family = null, model, resolved_from: from }, catalog) {
  if (!catalog || from === "alias") return null;
  const entry = catalog.models.find((candidate) => candidate.id === model) ?? null;
  const suggestion = (id) => (id && visibleModels(catalog, modelFamily(id)).length ? modelFamily(id) ?? id : id);
  const first = visibleModels(catalog)[0]?.id ?? null;
  if (["successor", "default", "bundled"].includes(from)) return { kind: "family-missing", suggestion: suggestion(from === "successor" ? model : first) };
  if (entry?.successor) return { kind: "model-retiring", retires_at: entry.retires_at, suggestion: suggestion(entry.successor) };
  return entry ? null : { kind: "model-unlisted", suggestion: suggestion(first) };
}

/** Las gamas que el catálogo ofrece y Nilo no conoce ni el propietario declaró. */
export function newFamilies(provider, catalog, assigned = {}) {
  const known = (family) => Object.hasOwn(familiesOf(provider), family) || assignedModel(assigned, provider, family) !== null
    || Object.values(assigned?.[provider] ?? {}).includes(family);
  return [...new Set(visibleModels(catalog).map((entry) => entry.family).filter((family) => family !== null && !known(family)))];
}

/** El esfuerzo pedido o, si el catálogo dice que ese modelo no lo admite, el mayor que admite sin pasarse (o el menor, si todos se pasan). */
export function supportedEffort(model, effort, catalog = null) {
  const efforts = catalog?.models.find((entry) => entry.id === model)?.efforts ?? [];
  if (!efforts.length || efforts.includes(effort)) return effort;
  const ordered = EFFORT_ORDER.filter((candidate) => efforts.includes(candidate));
  return ordered.filter((candidate) => EFFORT_ORDER.indexOf(candidate) < EFFORT_ORDER.indexOf(effort)).at(-1) ?? ordered[0];
}
