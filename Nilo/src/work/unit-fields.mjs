/**
 * Dueño de qué es cada campo de una unit (10.0.0). Cada propiedad de
 * `work-item.schema.json` tiene aquí una clase, y la clase dice quién la cambia
 * y con qué regla. Hasta 10.0.0 eran cuatro listas sueltas en `work-items`
 * (`PLANNING_FIELDS`, `AMENDABLE`, `CONTRACT_FIELDS`, `TREE_FIELDS`), y ninguna
 * decía qué campos no tenían vía: por eso `depends_on` quedó sin comando que lo
 * cambiara. Un campo nuevo del schema no pasa la prueba hasta tener clase.
 */

/**
 * La versión del schema de la unit que escribe y lee Nilo. Una anterior la
 * convertía `upgrade` hasta 12.x; desde 13.0.0 un proyecto anterior a 11.0.0 sube
 * primero a 12.x (`UPGRADE_FROM`). No hay lectura de dos formas.
 * 1.4.0 (10.0.0): `created_by`, `changes[]` y `REMOVED`. 1.5.0 (10.1.0, E1):
 * `depends_on` admitía una petición a otro servicio (`request:<servicio>/REQ-…`);
 * las peticiones salen en 16.0.0 (U4) y `upgrade` quita las que quedaron. 1.6.0
 * (21.3.0, W1): `needs_external`, opcional; `upgrade` sólo cambia la versión.
 * 1.7.0 (1.4.0, NT2): `notes`, las notas que la unit resuelve, opcional; `upgrade`
 * sólo cambia la versión.
 */
import { t } from "#core/texts";
export const UNIT_SCHEMA_VERSION = "1.7.0";

/**
 * Las versiones anteriores que `upgrade` convierte a la vigente: las que puede
 * tener un proyecto desde `UPGRADE_FROM` (11.0.0). Cada una sólo se diferencia
 * por campos opcionales (y 1.5.0 por las peticiones, que se quitan aparte).
 */
export const PREVIOUS_UNIT_SCHEMA_VERSIONS = Object.freeze(["1.5.0", "1.6.0"]);

/** Las clases de campo, con quién los cambia. */
export const FIELD_CLASSES = Object.freeze({
  identity: t("fija al crear la unit: nadie la cambia"),
  contract: t("del planner: lo que la unit se compromete a entregar; cambiarlo cierra el run abierto"),
  planning: t("del planner: cómo se gobierna y se ordena la unit"),
  placement: t("del planner: la posición en el árbol, que vive en initiative.json y no en la unit"),
  runtime: t("sólo de Nilo: la escriben sus comandos (estado, hallazgos, decisiones, constancias), no el planner"),
  legacy: t("heredada y de sólo lectura: ya nadie la escribe"),
});

/**
 * Lo que cada campo añade a su clase:
 * - `kinds`: los kind de unit que lo admiten (sin él, todos);
 * - `derivedInCode`: en kind=code se deriva del code_unit y no se escribe aparte;
 * - `tree`: el árbol lo comprueba (la fase admite rol, kind y entregable; el bloque cubre lo que escribe).
 */
const field = (fieldClass, traits = {}) => Object.freeze({ class: fieldClass, ...traits });

export const UNIT_FIELDS = Object.freeze({
  $schema: field("identity"),
  schema_version: field("identity"),
  id: field("identity"),
  kind: field("identity", { tree: true }),
  created_at: field("identity"),
  created_by: field("identity"),
  // De qué unit viene la que work:split recreó en otra initiative (PL2, 1.4.1).
  moved_from: field("identity"),
  // Las señales de la revisión del plan con que se registró (ME1, 1.5.0): constancia del registro, que metrics:flow compara con las de ahora.
  plan_signals: field("identity"),
  goal: field("contract"),
  read_set: field("contract", { derivedInCode: true }),
  write_set: field("contract", { derivedInCode: true, tree: true }),
  acceptance: field("contract", { derivedInCode: true }),
  tests: field("contract", { derivedInCode: true }),
  code_unit: field("contract", { kinds: ["code"] }),
  visual: field("contract", { kinds: ["code"] }),
  risk: field("planning"),
  execution_profile: field("planning", { kinds: ["code"] }),
  depends_on: field("planning"),
  assigned_role: field("planning", { tree: true }),
  deliverable: field("planning", { tree: true }),
  security: field("planning"),
  // Lo que la unit necesita de otro proveedor (W1, 21.3.0): se decide al planificarla.
  needs_external: field("planning"),
  // Por qué no se reorganiza ahora el punto caliente que la unit toca (F2, 22.8.0): lo decide la sesión al planificar.
  structure_decision: field("planning", { kinds: ["code"] }),
  // Las notas que la unit resuelve (NT2, 1.4.0): su estado se deriva del de las units que las citan.
  notes: field("planning"),
  status: field("runtime"),
  updated_at: field("runtime"),
  relations: field("runtime"),
  decisions: field("runtime"),
  changes: field("runtime"),
  removal: field("runtime"),
  human_gate: field("legacy"),
  awaiting_owner: field("legacy"),
  owner_decisions: field("legacy"),
});

/** La clase de un campo de la unit, o null si no es un campo suyo. */
export const fieldClass = (name) => (Object.hasOwn(UNIT_FIELDS, name) ? UNIT_FIELDS[name].class : null);

const fieldsWhere = (test) => Object.freeze(Object.keys(UNIT_FIELDS).filter((name) => test(UNIT_FIELDS[name])));

/** Lo que una unit se compromete a entregar: los campos `contract`. */
export const CONTRACT_FIELDS = fieldsWhere((entry) => entry.class === "contract");

/** Los campos que el árbol comprueba de cada unit. */
export const TREE_FIELDS = fieldsWhere((entry) => entry.tree === true);

/** Los campos del contrato que en kind=code salen del code_unit. */
export const DERIVED_IN_CODE = fieldsWhere((entry) => entry.derivedInCode === true);

/** ¿Admite una unit de este kind el campo? */
export const admitsField = (name, kind) => !UNIT_FIELDS[name]?.kinds || UNIT_FIELDS[name].kinds.includes(kind);

/**
 * ¿Exige cambiar el campo la autoridad de planificación? Todo lo que no es
 * `runtime`: lo que escriben los comandos de Nilo no pasa por el planner, y un
 * campo que no está en el catálogo tampoco se escribe sin ella.
 */
export const needsPlanningAuthority = (name) => fieldClass(name) !== "runtime";

/** Los campos del contrato que el planner escribe en una unit de este kind; el resto se deriva. */
export const writableContract = (kind) => CONTRACT_FIELDS.filter((name) => admitsField(name, kind) && !(kind === "code" && UNIT_FIELDS[name].derivedInCode));
