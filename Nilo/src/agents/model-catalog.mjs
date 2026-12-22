import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { scopedRead } from "#core/read-scope";

/**
 * Las gamas de modelos de cada proveedor y qué modelo es hoy cada una (MD1,
 * 1.6.1). La gama es lo que decide el propietario y no caduca; el modelo
 * concreto es un dato del proveedor y cambia solo:
 *
 * - En Claude la gama es el alias (`opus`) y la resuelve su CLI.
 * - En Codex la resuelve Nilo con el catálogo que la CLI de Codex mantiene en
 *   su carpeta (`models_cache.json`): el visible de mayor prioridad de la gama.
 *   Si ese catálogo falta, no se entiende o no trae la gama, vale `bundled`, el
 *   vigente al publicar esta versión de Nilo.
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

/** ¿Admite `provider` este modelo en un ajuste por rol? Una de sus gamas o, donde se puede fijar, un modelo concreto de ellas. */
export function acceptsModel(provider, model) {
  const families = familiesOf(provider);
  if (typeof model !== "string") return false;
  if (Object.hasOwn(families, model)) return true;
  const family = modelFamily(model);
  return PINNABLE_PROVIDERS.includes(provider) && family !== null && Object.hasOwn(families, family);
}

/** Un modelo del catálogo de Codex, o null si la entrada no se entiende. */
function catalogEntry(entry) {
  if (!entry || typeof entry.slug !== "string" || !entry.slug) return null;
  const efforts = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels.map((level) => level?.effort).filter((effort) => EFFORT_ORDER.includes(effort)) : [];
  return Object.freeze({ id: entry.slug, family: modelFamily(entry.slug), visible: entry.visibility === "list", priority: Number.isFinite(entry.priority) ? entry.priority : Infinity, efforts: Object.freeze(efforts) });
}

/**
 * El catálogo que la CLI de `provider` mantiene, o `null` si no hay ninguno que
 * se entienda. Es un fichero interno de Codex: que falte o cambie de forma no es
 * un error de Nilo, y quien resuelve dice con qué resolvió.
 */
export async function readModelCatalog(provider, { env = process.env } = {}) {
  if (provider !== "codex") return null;
  const path = join(env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
  return scopedRead(`model-catalog:${path}`, async () => {
    let models;
    try { models = JSON.parse(await readFile(path, "utf8"))?.models; } catch { return null; }
    const entries = Array.isArray(models) ? models.map(catalogEntry).filter(Boolean) : [];
    return entries.length ? Object.freeze({ models: Object.freeze(entries) }) : null;
  });
}

/**
 * El modelo con que se lanza `name` (una gama o un modelo concreto) y de dónde
 * sale: `alias` (lo resuelve la CLI), `pinned` (el propietario fijó ese),
 * `catalog` o `bundled`.
 */
export function resolveModel(provider, name, catalog = null) {
  const families = familiesOf(provider);
  if (!Object.hasOwn(families, name)) return { model: name, resolved_from: "pinned" };
  const { bundled } = families[name];
  if (!bundled) return { model: name, resolved_from: "alias" };
  const [current] = (catalog?.models ?? []).filter((entry) => entry.visible && entry.family === name).sort((left, right) => left.priority - right.priority);
  return current ? { model: current.id, family: name, resolved_from: "catalog" } : { model: bundled, family: name, resolved_from: "bundled" };
}

/** El esfuerzo pedido o, si el catálogo dice que ese modelo no lo admite, el mayor que admite sin pasarse (o el menor, si todos se pasan). */
export function supportedEffort(model, effort, catalog = null) {
  const efforts = catalog?.models.find((entry) => entry.id === model)?.efforts ?? [];
  if (!efforts.length || efforts.includes(effort)) return effort;
  const ordered = EFFORT_ORDER.filter((candidate) => efforts.includes(candidate));
  return ordered.filter((candidate) => EFFORT_ORDER.indexOf(candidate) < EFFORT_ORDER.indexOf(effort)).at(-1) ?? ordered[0];
}
