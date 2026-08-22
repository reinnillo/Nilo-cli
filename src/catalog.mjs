const definitions = [
  ["README.md", "DOC-INDEX", "Indice y mapa de todas las fuentes documentales", []],
  ["PROJECT.md", "DOC-PROJECT", "Problema, usuarios, alcance, invariantes y metricas", ["ROADMAP.md", "STATUS.md"]],
  ["STATUS.md", "DOC-STATUS", "Estado verificable, bloqueos, decisiones y siguiente trabajo", ["PROJECT.md", "ROADMAP.md", "RELEASES.md"]],
  ["ROADMAP.md", "DOC-ROADMAP", "Resultados futuros, dependencias, prioridad y gates", ["PROJECT.md", "STATUS.md", "PLAN_MASTER.md"]],
  ["PLAN_MASTER.md", "DOC-PLAN-MASTER", "Plan canonico, fases y relacion entre resultados", ["ROADMAP.md", "TECHNICAL_PLAN.md", "HUMAN_PLAN.md"]],
  ["TECHNICAL_PLAN.md", "DOC-TECHNICAL-PLAN", "Unidades tecnicas ejecutables y criterios de aceptacion", ["PLAN_MASTER.md", "ARCHITECTURE.md", "TESTING.md"]],
  ["HUMAN_PLAN.md", "DOC-HUMAN-PLAN", "Decisiones, aprobaciones y acciones reservadas a personas", ["PLAN_MASTER.md", "LEGAL_COMPLIANCE.md", "RELEASES.md"]],
  ["ARCHITECTURE.md", "DOC-ARCHITECTURE", "Componentes, flujos, dependencias y restricciones", ["ARCHITECTURE_BOUNDARIES.md", "DATA_MODEL.md", "API.md"]],
  ["ARCHITECTURE_BOUNDARIES.md", "DOC-ARCHITECTURE-BOUNDARIES", "Limites de modulos, imports, despliegues y confianza", ["ARCHITECTURE.md", "INTEGRATIONS.md", "SECURITY.md"]],
  ["API.md", "DOC-API", "Contratos publicos, versionado, errores y compatibilidad", ["ARCHITECTURE.md", "DATA_MODEL.md", "INTEGRATIONS.md"]],
  ["DATA_MODEL.md", "DOC-DATA-MODEL", "Entidades, invariantes, relaciones y migraciones", ["DATA_LIFECYCLE.md", "API.md", "SECURITY.md"]],
  ["DATA_LIFECYCLE.md", "DOC-DATA-LIFECYCLE", "Retencion, exportacion, borrado, respaldo y privacidad", ["DATA_MODEL.md", "LEGAL_COMPLIANCE.md", "OPERATIONS.md"]],
  ["DEVELOPMENT_RULES.md", "DOC-DEVELOPMENT-RULES", "Autoridad y reglas obligatorias para cambios seguros", ["TESTING.md", "SECURITY.md", "adr/README.md"]],
  ["TESTING.md", "DOC-TESTING", "Estrategia, comandos, fixtures, riesgo y evidencia", ["DEVELOPMENT_RULES.md", "PERFORMANCE.md", "SECURITY.md"]],
  ["SECURITY.md", "DOC-SECURITY", "Activos, controles, secretos y programa de seguridad", ["THREAT_MODEL.md", "INCIDENT_RESPONSE.md", "LEGAL_COMPLIANCE.md"]],
  ["THREAT_MODEL.md", "DOC-THREAT-MODEL", "Amenazas, actores, superficies, mitigaciones y riesgo residual", ["SECURITY.md", "ARCHITECTURE_BOUNDARIES.md", "INCIDENT_RESPONSE.md"]],
  ["PERMISSIONS.md", "DOC-PERMISSIONS", "Roles, acciones, recursos y decisiones de autorizacion", ["SECURITY.md", "API.md", "HUMAN_PLAN.md"]],
  ["ENVIRONMENTS.md", "DOC-ENVIRONMENTS", "Entornos, configuracion y dependencias sin secretos", ["DEPLOYMENT.md", "OPERATIONS.md", "SECURITY.md"]],
  ["DEPLOYMENT.md", "DOC-DEPLOYMENT", "Build, pipeline, rollout, migraciones y rollback", ["ENVIRONMENTS.md", "RELEASES.md", "OPERATIONS.md"]],
  ["OPERATIONS.md", "DOC-OPERATIONS", "Objetivos de servicio, runbooks, backups y ownership", ["OBSERVABILITY.md", "INCIDENT_RESPONSE.md", "DEPLOYMENT.md"]],
  ["OBSERVABILITY.md", "DOC-OBSERVABILITY", "SLI, SLO, logs, metricas, trazas y alertas", ["OPERATIONS.md", "PERFORMANCE.md", "INCIDENT_RESPONSE.md"]],
  ["PERFORMANCE.md", "DOC-PERFORMANCE", "Presupuestos, baselines, carga y regresiones", ["TESTING.md", "OBSERVABILITY.md", "ARCHITECTURE.md"]],
  ["INCIDENT_RESPONSE.md", "DOC-INCIDENT-RESPONSE", "Severidad, contencion, recuperacion y postmortem", ["SECURITY.md", "OPERATIONS.md", "SUPPORT.md"]],
  ["RELEASES.md", "DOC-RELEASES", "Versiones, compatibilidad, rollout y evidencia de releases", ["DEPLOYMENT.md", "CHANGELOG.md", "STATUS.md"]],
  ["CHANGELOG.md", "DOC-CHANGELOG", "Cambios observables por version", ["RELEASES.md", "STATUS.md"]],
  ["INTEGRATIONS.md", "DOC-INTEGRATIONS", "Sistemas externos, contratos, permisos y fallos", ["API.md", "ARCHITECTURE_BOUNDARIES.md", "SECURITY.md"]],
  ["ANALYTICS.md", "DOC-ANALYTICS", "Eventos, metricas, calidad y gobierno de analitica", ["DATA_MODEL.md", "LEGAL_COMPLIANCE.md", "PROJECT.md"]],
  ["LEGAL_COMPLIANCE.md", "DOC-LEGAL-COMPLIANCE", "Obligaciones, mercados, datos, contratos y revisiones", ["DATA_LIFECYCLE.md", "SECURITY.md", "HUMAN_PLAN.md"]],
  ["ACCESSIBILITY.md", "DOC-ACCESSIBILITY", "Requisitos, auditorias y evidencia de accesibilidad", ["DESIGN_SYSTEM.md", "TESTING.md", "PRODUCT.md"]],
  ["DESIGN_SYSTEM.md", "DOC-DESIGN-SYSTEM", "Tokens, componentes, estados y reglas visuales", ["BRAND_SYSTEM.md", "ACCESSIBILITY.md", "PRODUCT.md"]],
  ["BRAND_SYSTEM.md", "DOC-BRAND-SYSTEM", "Identidad, voz, color, tipografia y movimiento", ["DESIGN_SYSTEM.md", "PRODUCT.md"]],
  ["PRODUCT.md", "DOC-PRODUCT", "Capacidades, flujos, experiencia y contratos de producto", ["PROJECT.md", "UX_RESEARCH.md", "ANALYTICS.md"]],
  ["UX_RESEARCH.md", "DOC-UX-RESEARCH", "Preguntas, metodos, hallazgos y decisiones de investigacion", ["PRODUCT.md", "ACCESSIBILITY.md", "ROADMAP.md"]],
  ["SUPPORT.md", "DOC-SUPPORT", "Canales, severidad, tiempos y escalamiento de soporte", ["OPERATIONS.md", "INCIDENT_RESPONSE.md", "PRODUCT.md"]],
  ["GLOSSARY.md", "DOC-GLOSSARY", "Lenguaje compartido y terminos de dominio", ["PROJECT.md", "DATA_MODEL.md", "API.md"]],
  ["adr/README.md", "DOC-ADR-INDEX", "Indice, estados y plantilla de decisiones transversales", ["ARCHITECTURE.md", "DEVELOPMENT_RULES.md"]],
].map(([path, id, purpose, related]) => Object.freeze({ path, id, purpose, related: Object.freeze(related) }));

export const documentationCatalog = Object.freeze(definitions);

const minimalPaths = new Set(["README.md", "PROJECT.md", "STATUS.md", "DEVELOPMENT_RULES.md", "TESTING.md"]);

export const documentationProfiles = Object.freeze({
  minimal: Object.freeze(definitions.filter((entry) => minimalPaths.has(entry.path)).map((entry) => entry.path)),
  standard: Object.freeze(definitions.map((entry) => entry.path)),
});

export function documentsForProfile(profile) {
  const documents = documentationProfiles[profile];
  if (!documents) throw new Error(`Perfil de documentacion desconocido: ${profile}`);
  return documents;
}

export function definitionForDocument(path) {
  const definition = definitions.find((entry) => entry.path === path);
  if (!definition) throw new Error(`Documento fuera del catalogo: ${path}`);
  return definition;
}
