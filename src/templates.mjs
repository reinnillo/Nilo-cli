import { readFile } from "node:fs/promises";
import { definitionForDocument, documentationCatalog } from "./catalog.mjs";
import { roleContractBlock } from "./roles.mjs";

const templatesRoot = new URL("../templates/", import.meta.url);

export async function renderTemplate(relativePath, context) {
  let source;
  try {
    source = await readFile(new URL(relativePath.replaceAll("\\", "/"), templatesRoot), "utf8");
  } catch (error) {
    // Los perfiles históricos del orquestador no pertenecen al artefacto de
    // consumo. Conservamos sólo el enlace local al prompt canónico generado.
    const profile = /^profiles\/(claude|codex)\/orchestrator\.md$/.exec(relativePath.replaceAll("\\", "/"));
    if (!profile || error?.code !== "ENOENT") throw error;
    source = `# ${profile[1] === "claude" ? "Claude" : "Codex"} profile: orchestrator\n\nLee \`.harness/prompts/orchestrator.md\`. Coordina el trabajo dentro del proyecto consumidor.`;
  }
  return source
    .replaceAll("{{PROJECT_NAME}}", context.projectName)
    .replaceAll("{{DATE}}", context.date)
    .replaceAll("{{DOCS_PROFILE}}", context.docsProfile)
    .replaceAll("{{DOCS_ROOT}}", context.docsRoot);
}

function titleFor(path) {
  return path
    .replace(/\.md$/i, "")
    .replaceAll("_", " ")
    .replaceAll("/", " — ")
    .toLowerCase()
    .replace(/(^|\s)\p{L}/gu, (letter) => letter.toUpperCase());
}

function metadata(definition, context) {
  const indexLink = definition.path.includes("/") ? "../README.md" : "README.md";
  const related = definition.related.length
    ? definition.related
        .map((path) => `- [${path}](${definition.path.includes("/") ? `../${path}` : path})`)
        .join("\n")
    : `- [Indice documental](${indexLink})`;
  return `
\`\`\`text
DOC-ID: ${definition.id}
STATUS: DRAFT
OWNER: TODO
LAST-VERIFIED: ${context.date}
UPDATE-TRIGGERS: cambia el contrato, la evidencia, el responsable o una dependencia relacionada
\`\`\`

## Navegacion

- [Indice documental](${indexLink})
${related}

## Busqueda rapida

\`\`\`powershell
rg -n "DOC-ID|STATUS:|OWNER:|LAST-VERIFIED" ${context.docsRoot}
rg -n "TODO|DECISION-REQUIRED|BLOCKED|DEPRECATED" ${context.docsRoot}
rg -n "${definition.id}|${definition.path.replace(/\.md$/i, "")}" ${context.docsRoot}
\`\`\`
`;
}

function genericBody(definition) {
  return `
## Proposito

${definition.purpose}.

## Contrato actual

TODO: documentar hechos comprobados, alcance, responsables e invariantes.

## Decisiones y limites

TODO: registrar decisiones vigentes, alternativas rechazadas y fuera de alcance.

## Evidencia

TODO: enlazar codigo, pruebas, configuracion, metricas o fuentes primarias.

## Pendientes

- TODO: convertir cada pendiente en una accion con responsable y condicion de cierre.
`;
}

function documentationIndex(context, profilePaths) {
  const definition = definitionForDocument("README.md");
  const rows = documentationCatalog
    .filter((entry) => profilePaths.includes(entry.path))
    .map((entry) => `| [${entry.path}](${entry.path}) | ${entry.id} | ${entry.purpose} |`)
    .join("\n");
  return `# Documentacion de ${context.projectName}\n${metadata(definition, context)}
Este directorio es la memoria mantenible del proyecto. Project Harness lo inicializo el
${context.date} con el perfil \`${context.docsProfile}\`. Un montaje posterior crea archivos
faltantes, pero nunca reemplaza contenido existente.

## Catalogo

| Documento | DOC-ID | Proposito |
|---|---|---|
${rows}

## Reglas del grafo documental

- Cada tema tiene una sola fuente canonica.
- Todo documento expone identidad, propietario, vigencia, navegacion y busqueda con \`rg\`.
- Las relaciones se enlazan en ambos sentidos cuando cambian autoridad o comportamiento.
- Un documento reemplazado apunta al sucesor y queda \`DEPRECATED\`; no se mantiene en paralelo.
- \`${context.docsRoot}/STATUS.md\` anuncia el trabajo vigente y enlaza la evidencia, no la duplica.
`;
}

export async function renderDocumentation(path, context, profilePaths) {
  if (path === "README.md") return documentationIndex(context, profilePaths);
  const definition = definitionForDocument(path);
  let specialized = null;
  try {
    specialized = await renderTemplate(`docs/${path}`, context);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
  }
  if (!specialized) {
    return `# ${context.projectName} — ${titleFor(path)}\n${metadata(definition, context)}${genericBody(definition)}`;
  }
  const newline = specialized.indexOf("\n");
  const heading = newline === -1 ? specialized : specialized.slice(0, newline);
  const body = newline === -1 ? "" : specialized.slice(newline + 1);
  return `${heading}\n${metadata(definition, context)}\n${body}`;
}

/**
 * Prompt canónico de un rol: la plantilla editable más el bloque de contrato
 * generado desde el catálogo. Install y upgrade lo usan igual, de modo que un
 * proyecto ya migrado recibe el contrato sin edición manual.
 */
export async function renderRolePrompt(roleId, context) {
  let body;
  try {
    body = (await renderTemplate(`prompts/${roleId}.md`, context)).trimEnd();
  } catch (error) {
    // El paquete consumidor no lleva el prompt histórico del orquestador: antes
    // exponía una ruta de reporte hacia el producto productor. El contrato de
    // rol generado abajo conserva las reglas operativas necesarias.
    if (roleId !== "orchestrator" || error?.code !== "ENOENT") throw error;
    body = "Coordina el trabajo dentro del proyecto consumidor y conserva toda evidencia localmente.";
  }
  return `${body}\n\n${roleContractBlock(roleId)}\n`;
}
