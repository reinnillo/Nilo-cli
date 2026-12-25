/**
 * Lo que un proveedor sabe hacer y una unit puede necesitar (W1, 21.3.0).
 *
 * Hasta 21.2.x la elección de otro proveedor vivía sólo en el contexto del
 * orchestrator: `strengths` era texto libre y la unit no declaraba nada, así
 * que `next` no podía proponer el run ni el permiso pedirse al planificar. Aquí
 * está el vocabulario cerrado: cada capacidad con lo que el propietario lee de
 * ella y el acceso que necesita su run (`write` deja ficheros en `out/`, `read`
 * sólo responde). Qué proveedor tiene cada una lo dice el catálogo
 * (`EXTERNAL_AGENTS`); qué necesita una unit, su `needs_external`.
 *
 * Es un módulo hoja: lo leen la validación de la unit y el catálogo sin que uno
 * dependa del otro.
 */
import { t } from "#core/texts";
export const EXTERNAL_CAPABILITIES = Object.freeze({
  "image-generation": Object.freeze({ get label() { return t("generación y edición de imágenes y trabajo visual"); }, access: "write" }),
  "long-context": Object.freeze({ get label() { return t("contexto muy largo, para leer muchos ficheros o documentos a la vez"); }, access: "read" }),
  "long-reasoning": Object.freeze({ get label() { return t("razonamiento largo y revisión cuidadosa"); }, access: "read" }),
  "code-review": Object.freeze({ get label() { return t("una segunda opinión sobre código"); }, access: "read" }),
});

export const CAPABILITY_IDS = Object.freeze(Object.keys(EXTERNAL_CAPABILITIES));

const NEED_KEYS = Object.freeze(["capability", "required", "purpose"]);

/**
 * Los problemas de un `needs_external` (vacío si es válido): la capacidad es
 * una conocida, `required` dice si la unit espera sin el insumo o sigue sin él,
 * y `purpose` es lo que se encarga, en una frase que el agente externo entienda.
 */
export function externalNeedProblems(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [t("es un objeto { capability, required, purpose }")];
  const problems = [];
  for (const key of Object.keys(value)) if (!NEED_KEYS.includes(key)) problems.push(t`${key} no es un campo suyo (${NEED_KEYS.join(", ")})`);
  if (!CAPABILITY_IDS.includes(value.capability)) problems.push(t`capability ${JSON.stringify(value.capability)} no es una capacidad conocida (${CAPABILITY_IDS.join(", ")})`);
  if (typeof value.required !== "boolean") problems.push(t("required es true (la unit espera sin el insumo) o false (sigue sin él, con la decisión registrada)"));
  if (typeof value.purpose !== "string" || value.purpose.trim().length < 12) problems.push(t("purpose dice qué se encarga, en al menos 12 caracteres"));
  return problems;
}

/** El acceso que necesita el run de una capacidad. */
export const capabilityAccess = (capability) => EXTERNAL_CAPABILITIES[capability]?.access ?? "read";
