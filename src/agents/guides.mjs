import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, resolveProject } from "#core/paths";
import { t } from "#core/texts";

/**
 * Guías bajo demanda (X2, 5.13.0).
 *
 * Los prompts de rol cargaban en cada sesión procedimientos que sólo sirven en
 * un momento del ciclo: cómo auditar, dónde guardar lo aprendido, cómo
 * depurar un escalado. Ahora el prompt es el núcleo —autoridad, límites,
 * contrato y protocolo de decisiones— y el procedimiento vive aquí; `next`
 * nombra la guía cuando el estado la pide.
 *
 * Una guía instalada en `.Nilo/guides` manda; si falta (un proyecto aún sin
 * `upgrade`), se lee la del paquete para que `next` nunca apunte al vacío.
 */

export const GUIDE_TOPICS = Object.freeze(["architecture", "audit", "autonomy", "chat", "claim-handoff", "closing", "debugging", "delegation-launch",
  "deploy", "docker", "explore", "external-agents", "harness-feedback", "hub", "human-gate", "initiatives", "knowledge-placement", "live", "move", "planning", "repeated-failures", "suggestions", "timing", "view"]);

export function guidePath(root, topic) {
  return join(root, ".Nilo", "guides", `${topic}.md`);
}

export function guideTemplate(topic) {
  return `nilo/guides/${topic}.md`;
}

/** `nilo guide [TEMA]`: la guía pedida, o la lista de las que hay. */
export async function readGuide({ project = ".", topic } = {}) {
  if (topic === undefined) return { topics: [...GUIDE_TOPICS] };
  if (!GUIDE_TOPICS.includes(topic)) {
    throw new Error(t`GUIDE-UNKNOWN: ${topic} no es una guía; las que hay: ${GUIDE_TOPICS.join(", ")}`);
  }
  const root = await resolveProject(project).catch(() => null);
  if (root && await exists(guidePath(root, topic))) return { topic, source: "project", content: await readFile(guidePath(root, topic), "utf8") };
  return { topic, source: "package", content: await readFile(new URL(`../../templates/${guideTemplate(topic)}`, import.meta.url), "utf8") };
}
