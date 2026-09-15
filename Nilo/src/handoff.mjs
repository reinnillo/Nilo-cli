import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileSafely } from "./files.mjs";
import { writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { listWorkItems } from "./work-items.mjs";
import { ensureOperationalDocument, statusDocument } from "./operational-docs.mjs";

function bullets(values, empty = "- Ninguno") {
  return values.length ? values.map((value) => `- \`${value}\``).join("\n") : empty;
}

export function selectCurrent(items) {
  return items.find((item) => item.status === "IN_PROGRESS")
    ?? items.find((item) => item.status === "AWAITING_AUDIT")
    ?? items.find((item) => item.status === "AWAITING_SECURITY_RETEST")
    ?? items.find((item) => item.status === "AWAITING_ORCHESTRATOR")
    ?? items.find((item) => item.status === "READY")
    ?? items.find((item) => item.status === "BLOCKED")
    ?? null;
}

export function renderHandoff(projectName, docsRoot, item) {
  if (!item) return `# ${projectName} — handoff operativo\n\nNo hay work-items abiertos.\n`;
  return `# ${projectName} — handoff operativo\n\n` +
    `WORK-ITEM: ${item.id}\nSTATUS: ${item.status}\nRISK: ${item.risk}\nHUMAN-GATE: ${item.human_gate ?? "none"}\n\n` +
    `## Objetivo\n\n${item.goal}\n\n` +
    `## Read-set\n\n${bullets(item.read_set)}\n\n` +
    `## Write-set\n\n${bullets(item.write_set)}\n\n` +
    `## Aceptación\n\n${bullets(item.acceptance, "- Pendiente de definir")}\n\n` +
    `## Pruebas\n\n${bullets(item.tests, "- Pendiente de definir")}\n\n` +
    `## Documentación operativa\n\n- \`${docsRoot}/STATUS.md\` se crea y actualiza por el proceso de work-items cuando exista trabajo.\n`;
}

export async function generateCurrent(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const config = JSON.parse(await readFile(paths.config, "utf8"));
  const items = await listWorkItems(root);
  const item = selectCurrent(items);
  const current = {
    $schema: "./schema/current.schema.json",
    schema_version: "1.0.0",
    updated_at: new Date().toISOString(),
    project: { name: config.project.name },
    adoption_mode: config.adoption.mode,
    status: item?.status ?? "IDLE",
    goal: item?.goal ?? "No hay work-items abiertos; el propietario debe definir el siguiente objetivo.",
    human_gate: item?.human_gate ?? null,
    work_item_id: item?.id ?? null,
  };
  await writeJsonAtomic(paths.current, current);
  const handoff = renderHandoff(config.project.name, config.paths.docs, item);
  if (item) await ensureOperationalDocument(root, config.paths.docs, "STATUS.md", statusDocument(item));
  // El handoff es generado por el harness; se reemplaza sólo mediante esta operación explícita.
  await writeJsonAtomic(join(paths.runtime, "handoff-source.json"), { current_sha_source: current, generated_at: new Date().toISOString() });
  const temporary = `${paths.handoff}.next`;
  if (await exists(temporary)) throw new Error(`Existe un handoff temporal sin reconciliar: ${temporary}`);
  await createFileSafely(temporary, handoff);
  const { rename } = await import("node:fs/promises");
  await rename(temporary, paths.handoff);
  return { current, handoff };
}

export async function readContext(project = ".") {
  const root = await resolveProject(project);
  return readFile(harnessPaths(root).handoff, "utf8");
}
