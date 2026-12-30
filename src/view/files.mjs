import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { SENSITIVE_NAMES } from "#core/untrusted-text";
import { redactSecrets } from "#execution/redact-secrets";
import { REPORT_FILE } from "#knowledge/exploration-report";
import { MEMORY_DIRECTORY } from "#knowledge/memory";
import { renderMarkdown } from "#view/markdown";

/**
 * Los ficheros de Nilo que la vista deja abrir (M3, 18.1.0): los `.md`, `.json`
 * y `.jsonl` de cada zona de estado que nombra `harnessPaths`, con la etiqueta de
 * lo que guardan, y los `.md` que Nilo escribe fuera de `.Nilo/`. No es un
 * recorrido de `.Nilo/` a ciegas: los locks, las cachés, el contexto de sesión,
 * las plantillas instaladas y la copia de instantáneas no son estado que mirar.
 * Un fichero cuyo nombre es de secretos (`SENSITIVE_NAMES`) no se lista, y lo que
 * se lee pasa por `redactSecrets`. Sólo se abre lo que está en el inventario.
 */

const FORMATS = Object.freeze({ ".md": "markdown", ".json": "json", ".jsonl": "jsonl" });
const MAX_FILES = 5000;
const MAX_JSONL_LINES = 500;

function areas(root) {
  const paths = harnessPaths(root);
  return [
    { label: t("Estado actual"), file: paths.current },
    { label: t("Relevo"), file: paths.handoff },
    { label: t("Configuración"), file: paths.config },
    { label: t("Plan de trabajo"), file: paths.workPlan },
    { label: t("Initiatives y units"), directory: paths.queue },
    { label: t("Trabajo archivado"), directory: join(paths.work, "history") },
    { label: t("Diario del almacén"), directory: join(paths.work, "journal") },
    { label: t("Human-Gate del proyecto"), file: join(paths.work, "human-gate.json") },
    { label: t("Runs de código"), directory: paths.codeRuns },
    { label: t("Auditorías de bloque"), directory: join(paths.runtime, "block-audits") },
    { label: t("Delegaciones y sesiones"), directory: paths.agents },
    // El registro de cada run de otro proveedor (V3, 22.2.0): la vista y el Observatorio enlazan su run.json. Lo que
    // el agente produjo no se lista: es salida de un agente externo, no estado de Nilo.
    { label: t("Runs de otro proveedor"), directory: join(paths.runtime, "external"), only: "run.json" },
    { label: "Claims", directory: paths.claims },
    { label: t("Hallazgos de auditoría"), directory: paths.findings },
    { label: t("Despliegue"), file: join(paths.runtime, "deploy.json") },
    { label: t("Métricas"), directory: join(paths.runtime, "metrics") },
    { label: t("Exploración"), directory: paths.exploration },
    { label: t("Informe de exploración"), file: join(root, REPORT_FILE) },
    { label: t("Memoria"), directory: join(root, MEMORY_DIRECTORY) },
  ];
}

const shown = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");
const formatOf = (name) => FORMATS[Object.keys(FORMATS).find((extension) => name.endsWith(extension))] ?? null;
const listed = (name) => formatOf(name) && !SENSITIVE_NAMES.test(name);

async function filesUnder(directory, only = null) {
  if (!(await exists(directory))) return [];
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && listed(entry.name) && (!only || entry.name === only)).map((entry) => join(entry.parentPath, entry.name));
}

/** El inventario: `{ path, label, format, size, modified_at }`, por zona y ruta. */
export async function niloFiles(project = ".") {
  const root = await resolveProject(project);
  const files = [];
  for (const area of areas(root)) {
    const paths = area.file ? ((await exists(area.file)) && listed(basename(area.file)) ? [area.file] : []) : await filesUnder(area.directory, area.only);
    for (const path of paths.sort()) {
      const info = await stat(path);
      files.push({ path: shown(root, path), label: area.label, format: formatOf(path), size: info.size, modified_at: info.mtime.toISOString() });
    }
  }
  return files.slice(0, MAX_FILES);
}

/** Un fichero del inventario, listo para mostrar: Markdown como HTML, JSON como dato y JSONL como sus líneas. */
export async function readNiloFile(project = ".", path) {
  const root = await resolveProject(project);
  const entry = (await niloFiles(root)).find((file) => file.path === path);
  if (!entry) throw Object.assign(new Error(t`VIEW-FILE-NOT-LISTED: ${path} no es un fichero de Nilo que la vista muestre`), { code: "VIEW-FILE-NOT-LISTED" });
  return readListed(root, entry);
}

/** El contenido de una entrada del inventario, para quien ya lo tiene: releerlo por cada fichero hacía la copia cuadrática (IW3, 1.8.0). */
export async function readListed(root, entry) {
  const text = redactSecrets(await readFile(join(root, ...entry.path.split("/")), "utf8"));
  if (entry.format === "markdown") return { ...entry, html: renderMarkdown(text) };
  if (entry.format === "jsonl") {
    const lines = text.split(/\r?\n/).filter((line) => line.trim());
    return { ...entry, total: lines.length, lines: lines.slice(-MAX_JSONL_LINES).map(parsedOrText) };
  }
  return { ...entry, data: parsedOrText(text) };
}

/** Un JSON ilegible se muestra como el texto que es, marcado: la vista no lo arregla ni lo esconde. */
function parsedOrText(text) {
  try { return JSON.parse(text); } catch { return { unreadable: true, text }; }
}
