import { readdir, readFile } from "node:fs/promises";
import { ownerDecisionBlock, roleContractBlock, subagentGuardLine } from "#agents/roles";
import { inEveryLanguage, t } from "#core/texts";

const templatesRoot = new URL("../../templates/", import.meta.url);

/**
 * Los schemas que el arnés instala en `.Nilo/schema/`: cada `templates/nilo/*.schema.json`,
 * renderizado. Una sola lista para `init` y `upgrade`: hasta 22.8.0 cada uno tenía la suya, y
 * un schema nuevo (el contrato de arquitectura) llegaba a un proyecto nuevo pero no a uno
 * actualizado.
 */
export async function harnessSchemas(context) {
  const names = (await readdir(new URL("nilo/", templatesRoot))).filter((name) => name.endsWith(".schema.json")).sort();
  return Promise.all(names.map(async (name) => ({ name, content: await renderTemplate(`nilo/${name}`, context) })));
}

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
 * Lo que tiene que decir el fichero `path`: lo instalado si es lo que `render` escribe en alguno de los idiomas de Nilo, y si
 * no, lo de ahora (ID1, 1.8.5). Actualizar no reescribe un fichero sólo porque este proceso hable otro idioma.
 */
export async function settledText(path, render) {
  const installed = await readFile(path, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  return installed !== null && (await Promise.all(inEveryLanguage(render))).includes(installed) ? installed : render();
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
    body = t("Coordina el trabajo dentro del proyecto consumidor y conserva toda evidencia localmente.");
  }
  return `${body}\n\n${roleContractBlock(roleId)}\n\n${ownerDecisionBlock(roleId)}\n`;
}
