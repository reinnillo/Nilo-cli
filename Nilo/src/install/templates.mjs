import { readFile } from "node:fs/promises";
import { ownerDecisionBlock, roleContractBlock, subagentGuardLine } from "#agents/roles";

const templatesRoot = new URL("../../templates/", import.meta.url);

export async function renderTemplate(relativePath, context) {
  let source;
  try {
    source = await readFile(new URL(relativePath.replaceAll("\\", "/"), templatesRoot), "utf8");
  } catch (error) { throw error; }
  return source
    .replaceAll("{{PROJECT_NAME}}", context.projectName)
    .replaceAll("{{DATE}}", context.date)
    .replaceAll("{{DOCS_ROOT}}", context.docsRoot)
    .replaceAll("{{SUBAGENT_GUARD}}", subagentGuardLine());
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
  return `${body}\n\n${roleContractBlock(roleId)}\n\n${ownerDecisionBlock(roleId)}\n`;
}
