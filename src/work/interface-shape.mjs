import { INITIATIVE_ID, UNIT_REF, canonicalJson, sha256 } from "#core/json";
import { t } from "#core/texts";
import { SHELL_SYNTAX } from "#execution/code-unit";
import { isOpenStatus } from "#work/unit-states";

/**
 * Lo que dos units se pasan entre sí (CT1, 1.8.0): la forma de una interfaz y su
 * huella, sin leer ni escribir nada.
 *
 * Una interfaz vive una sola vez, en `interfaces` del árbol de su initiative, y
 * nombra sus dos lados: quien la ofrece (`provides`) y quienes la usan
 * (`consumes`). Las units no guardan ninguna cita: cuál es su lado se deduce del
 * árbol. Hasta 1.7.5 cada unit describía la suya en texto libre
 * (`contract.inputs` y `contract.outputs`) y nada comprobaba que coincidieran.
 *
 * Con `check` (CT2, 1.8.0), el comando de una prueba que manda lo que de verdad
 * envía un lado a lo que de verdad acepta el otro. Entonces quien la usa espera a
 * quien la ofrece: esa dependencia se deduce de aquí (`interfaceDependencies`) y no
 * se copia en `depends_on`, donde podría quedar vieja.
 */

const DIRECTIONS = Object.freeze(["request", "response"]);
/** Lo que declara quien planifica; `changes`, la constancia de cada cambio, la escribe Nilo. */
export const INTERFACE_KEYS = Object.freeze(["id", "provides", "consumes", ...DIRECTIONS, "check"]);
const FIELD_KEYS = Object.freeze(["name", "type", "required", "description"]);
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const filled = (value) => typeof value === "string" && value.trim().length > 0;

/** Las interfaces de un árbol que se pueden leer. */
export const interfacesOf = (tree) => (Array.isArray(tree?.interfaces) ? tree.interfaces.filter(isRecord) : []);

/** Los dos lados de una interfaz: quien la ofrece primero. */
export const interfaceSides = (entry) => [entry.provides, ...(Array.isArray(entry.consumes) ? entry.consumes : [])];

/** Las interfaces en las que participa la unit, cada una con el lado que le toca. */
export function unitInterfaces(tree, unitId) {
  return interfacesOf(tree).filter((entry) => interfaceSides(entry).includes(unitId))
    .map((entry) => ({ entry, side: entry.provides === unitId ? "provides" : "consumes" }));
}

/** Las que llevan la prueba que junta sus dos lados. */
export const checkedInterfaces = (tree) => interfacesOf(tree).filter((entry) => filled(entry.check));

/** Quién espera a quién por las interfaces con prueba de estos árboles: cada unit que usa una, con las que se la ofrecen. */
export function interfaceDependencies(trees) {
  const providers = new Map();
  for (const entry of trees.flatMap(checkedInterfaces)) {
    for (const unit of entry.consumes) providers.set(unit, [...new Set([...(providers.get(unit) ?? []), entry.provides])]);
  }
  return providers;
}

/** La huella de lo que se pasan: cambia si cambia un campo, y no si entra otro consumidor ni si cambia su prueba. */
export const interfaceHash = (entry) => sha256(Object.fromEntries(DIRECTIONS.map((direction) => [direction, entry[direction] ?? []])));

/** ¿Son los mismos campos? */
export const sameFields = (left, right) => interfaceHash(left) === interfaceHash(right);

/** ¿Es la misma interfaz entera, con sus lados? La constancia de sus cambios no cuenta. */
export function sameInterface(left, right) {
  const declared = ({ changes: _changes, ...entry }) => canonicalJson(entry);
  return declared(left) === declared(right);
}

/** Con qué la nombra un brief y una entrega: su id y el principio de su huella. */
export const interfaceMark = ({ id, sha256: hash }) => `${id}@${hash.slice(0, 12)}`;

/** Los campos de una dirección en una línea cada uno, para el brief. */
export const fieldLines = (fields) => (fields ?? []).map((field) => `${field.name}: ${field.type}, ${field.required ? t("obligatorio") : t("opcional")}`
  + (field.description ? ` — ${field.description}` : ""));

function fieldErrors(entry, direction) {
  const fields = entry[direction];
  if (!Array.isArray(fields)) return [t`${direction} es la lista de sus campos (vacía si no lleva ninguno)`];
  const errors = [];
  const seen = new Set();
  for (const [index, field] of fields.entries()) {
    if (!isRecord(field) || !filled(field.name) || !filled(field.type) || typeof field.required !== "boolean"
      || (field.description !== undefined && !filled(field.description))) {
      errors.push(t`${direction}[${index}] lleva name, type y required (true o false), y description si hace falta decir quién lo calcula o qué significa`);
      continue;
    }
    const unknown = Object.keys(field).filter((key) => !FIELD_KEYS.includes(key));
    if (unknown.length) errors.push(t`${direction}[${index}] (${field.name}) no admite ${unknown.join(", ")}`);
    if (seen.has(field.name)) errors.push(t`${direction} repite el campo ${field.name}`);
    seen.add(field.name);
  }
  return errors;
}

/**
 * ¿Existe la unit que nombra un lado? La del árbol, sí. La que no está puede
 * haberse archivado, y sigue siendo un lado válido: su número lo asignó Nilo en
 * esta initiative y no se reutiliza, y una unit que es lado de una interfaz no
 * se retira ni se muda. Una con el id de un proyecto migrado no lleva número: su
 * existencia se comprueba al declarar la interfaz.
 */
function sideExists(ref, { initiative, placed, nextUnit }) {
  if (placed.has(ref) || !ref.includes("/")) return true;
  const [owner, number] = ref.split("/");
  return owner === initiative && Number(number.slice(2)) < nextUnit;
}

/**
 * Lo que incumple la prueba de una interfaz. Sus lados son units de código: es
 * el juicio de su entrega el que la corre. Y quien la usa no va en una fase
 * anterior a la de quien la ofrece, mientras las dos sigan abiertas: `next` no
 * abre una fase hasta cerrar la anterior, así que no se lanzaría nunca.
 */
function checkErrors(entry, { items, phaseOf }) {
  if (entry.check === undefined) return [];
  if (!filled(entry.check) || SHELL_SYNTAX.test(entry.check)) {
    return [t("lleva en check el comando de la prueba que junta sus dos lados, desde la raíz del proyecto y sin shell (| & ; < > $ `)")];
  }
  const problems = interfaceSides(entry).filter((ref) => items.has(ref) && items.get(ref).kind !== "code")
    .map((ref) => t`lleva check y ${ref} no es una unit de código: nadie juzgaría su entrega con él`);
  const open = (ref) => items.has(ref) && isOpenStatus(items.get(ref).status);
  for (const unit of (Array.isArray(entry.consumes) ? entry.consumes : []).filter(open)) {
    if (open(entry.provides) && phaseOf(unit) < phaseOf(entry.provides)) {
      problems.push(t`lleva check y ${unit}, que la usa, está en una fase anterior a la de ${entry.provides}, que la ofrece: no podría esperarla. Mueve una de las dos (nilo work:update)`);
    }
  }
  return problems;
}

/**
 * Lo que incumplen las interfaces de un árbol, como mensajes del validador único
 * (`initiativeTreeErrors`). `placed` son las units que están en el árbol y
 * `nextUnit`, el siguiente número de unit que Nilo asignaría; `items` y
 * `phaseOf`, cada unit que se conoce y el número de su fase.
 */
export function interfaceErrors(tree, { placed, nextUnit, items = new Map(), phaseOf = () => 0 }) {
  if (tree.interfaces === undefined) return [];
  if (!Array.isArray(tree.interfaces)) return [t("WORK-TREE-INTERFACE: interfaces es una lista")];
  const errors = [];
  const seen = new Set();
  for (const [index, entry] of tree.interfaces.entries()) {
    const label = t`la interfaz ${isRecord(entry) && filled(entry.id) ? entry.id : `[${index}]`}`;
    const problems = [];
    if (!isRecord(entry)) { errors.push(t`WORK-TREE-INTERFACE: ${label} es un objeto`); continue; }
    if (!filled(entry.id) || !INITIATIVE_ID.test(entry.id)) problems.push(t("no tiene un id válido"));
    else if (seen.has(entry.id)) problems.push(t("está dos veces"));
    seen.add(entry.id);
    const unknown = Object.keys(entry).filter((key) => !INTERFACE_KEYS.includes(key) && key !== "changes");
    if (unknown.length) problems.push(t`no admite ${unknown.join(", ")}`);
    if (!filled(entry.provides)) problems.push(t("no dice qué unit la ofrece (provides)"));
    if (!Array.isArray(entry.consumes) || !entry.consumes.length) problems.push(t("no dice qué units la usan (consumes, al menos una)"));
    const sides = interfaceSides(entry);
    if (new Set(sides).size !== sides.length) problems.push(t("nombra la misma unit más de una vez"));
    for (const ref of new Set(sides.filter(filled))) {
      if (!UNIT_REF.test(ref) || !sideExists(ref, { initiative: tree.id, placed, nextUnit })) problems.push(t`nombra ${ref}, que no es una unit de ${tree.id}`);
    }
    for (const direction of DIRECTIONS) problems.push(...fieldErrors(entry, direction));
    problems.push(...checkErrors(entry, { items, phaseOf }));
    if (Array.isArray(entry.request) && Array.isArray(entry.response) && !entry.request.length && !entry.response.length) problems.push(t("no lleva ningún campo"));
    errors.push(...problems.map((problem) => `WORK-TREE-INTERFACE: ${label} ${problem}`));
  }
  return errors;
}
