import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileSafely } from "#core/files";
import { writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { listWorkItems } from "#work/work-items";
import { heldBy } from "#work/human-gate";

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

/** Lo que el Human-Gate retiene de la unit actual, en una línea, o null. */
export async function currentHumanGate(root, item) {
  const held = await heldBy(root, item);
  return held.length ? held.map((question) => `${question.id}: ${question.question}`).join(" | ") : null;
}

export function renderHandoff(projectName, docsRoot, item, humanGate = null) {
  if (!item) return `# ${projectName} — handoff operativo\n\nNo hay work-items abiertos.\n`;
  return `# ${projectName} — handoff operativo\n\n` +
    `WORK-ITEM: ${item.id}\nSTATUS: ${item.status}\nRISK: ${item.risk}\nHUMAN-GATE: ${humanGate ?? "none"}\n\n` +
    `## Objetivo\n\n${item.goal}\n\n` +
    `## Read-set\n\n${bullets(item.read_set)}\n\n` +
    `## Write-set\n\n${bullets(item.write_set)}\n\n` +
    `## Aceptación\n\n${bullets(item.acceptance, "- Pendiente de definir")}\n\n` +
    `## Pruebas\n\n${bullets(item.tests, "- Pendiente de definir")}\n\n` +
    "";
}

export async function generateCurrent(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const config = JSON.parse(await readFile(paths.config, "utf8"));
  const items = await listWorkItems(root);
  const item = selectCurrent(items);
  const humanGate = await currentHumanGate(root, item);
  const current = {
    $schema: "./schema/current.schema.json",
    schema_version: "1.0.0",
    updated_at: new Date().toISOString(),
    project: { name: config.project.name },
    adoption_mode: config.adoption.mode,
    status: item?.status ?? "IDLE",
    goal: item?.goal ?? "No hay work-items abiertos; el propietario debe definir el siguiente objetivo.",
    // Lo que retiene ahora el Human-Gate de su initiative: una pregunta respondida no lo hace (#72).
    human_gate: humanGate,
    work_item_id: item?.id ?? null,
  };
  await writeJsonAtomic(paths.current, current);
  const handoff = renderHandoff(config.project.name, config.paths.docs, item, humanGate);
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
