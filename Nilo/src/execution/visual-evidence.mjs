import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { confinedPath, harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { unitKey } from "#work/unit-ref";
import { auditedByAgent } from "#work/unit-states";

/** La obligación es de la unit y su riesgo, no del rol ni de una extensión. */
export const needsVisualEvidence = (item) => item?.visual === true && auditedByAgent(item);

/** Archivos reales del directorio: una carpeta con sólo subcarpetas vacías no es evidencia. */
async function evidenceFiles(root, directory) {
  const folder = await confinedPath(root, directory);
  if (!(await stat(folder)).isDirectory()) throw new Error(t`${directory} no es un directorio`);
  const files = [];
  for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${directory}/${entry.name}`;
    // No se recorren enlaces: además de salir del árbol podrían formar ciclos.
    if (entry.isSymbolicLink()) throw new Error(t`${path} es un enlace, no evidencia propia del árbol`);
    if (entry.isDirectory()) files.push(...await evidenceFiles(root, path));
    else if (entry.isFile()) files.push({ path, source: await confinedPath(root, path) });
  }
  return files;
}

/**
 * La herramienta del proyecto produce la evidencia; Nilo sólo la conserva y
 * nombra. El árbol aislado de aceptación se borra al cerrar el bloque: citar
 * sus rutas temporales dejaría al auditor sin capturas. Cada ejecución guarda
 * su propia copia, fuera del candidato, sin pisar la de otra ronda o unit.
 */
export async function captureVisualEvidence(root, item, unit, { tree = null } = {}) {
  if (!needsVisualEvidence(item)) return undefined;
  const directory = unit.acceptance.visual_evidence;
  const missing = (reason) => ({ scope: "visual", status: "MISSING", directory: directory ?? null, paths: [],
    reason: t`VISUAL-EVIDENCE-REQUIRED: ${reason}; una unit visual de riesgo ${item.risk} entrega capturas, consola y peticiones fallidas con su aceptación` });
  if (!directory) return missing(t("falta acceptance.visual_evidence con el directorio donde escribe la herramienta del proyecto"));
  try {
    const files = await evidenceFiles(tree ?? root, directory);
    if (!files.length) return missing(t`${directory} está vacío`);
    const destination = join(harnessPaths(root).runtime, "visual-evidence", unitKey(item.id), randomUUID());
    const paths = [];
    for (const file of files) {
      const target = join(destination, relative(directory, file.path));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file.source, target);
      paths.push(relative(root, target).replaceAll("\\", "/"));
    }
    return { scope: "visual", status: "READY", directory, paths };
  } catch (error) {
    // La aceptación falla con el motivo; no se presenta una captura que no se pudo guardar.
    return missing(t`no se pudo conservar ${directory}: ${error.message}`);
  }
}

/** El exit del proceso se conserva; la falta de evidencia reprueba la aceptación aparte. */
export const acceptanceExitCode = (command) => command.exit_code === 0 && command.visual_evidence?.status === "MISSING" ? 1 : command.exit_code;
