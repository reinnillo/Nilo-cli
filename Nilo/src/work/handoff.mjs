import { readFile, rename } from "node:fs/promises";
import { createFileSafely } from "#core/files";
import { writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { p, t, toAgent } from "#core/texts";
import { listWorkItems } from "#work/work-items";
import { heldBy } from "#work/human-gate";
import { selectCurrent } from "#work/unit-states";
import { withoutPaused } from "#work/stream-paused";

function bullets(values, empty = t("- Ninguno")) {
  return values.length ? values.map((value) => `- \`${value}\``).join("\n") : empty;
}

/** Lo que el Human-Gate retiene de la unit actual, en una línea, o null. */
export async function currentHumanGate(root, item) {
  const held = await heldBy(root, item);
  return held.length ? held.map((question) => `${question.id}: ${question.question}`).join(" | ") : null;
}

export function renderHandoff(projectName, docsRoot, item, humanGate = null) { return toAgent(() => {
  if (!item) return t`# ${projectName} — handoff operativo\n\nNo hay work-items abiertos.\n`;
  return t(p`# ${projectName} — handoff operativo\n\n`,
    p`WORK-ITEM: ${item.id}\nSTATUS: ${item.status}\nRISK: ${item.risk}\nHUMAN-GATE: ${humanGate ?? "none"}\n\n`,
    p`## Objetivo\n\n${item.goal}\n\n`,
    p`## Read-set\n\n${bullets(item.read_set)}\n\n`,
    p`## Write-set\n\n${bullets(item.write_set)}\n\n`,
    p`## Aceptación\n\n${bullets(item.acceptance, t("- Pendiente de definir"))}\n\n`,
    p`## Pruebas\n\n${bullets(item.tests, t("- Pendiente de definir"))}\n\n`,
    "");
}); }

/** La unit actual y lo que de ella retiene el Human-Gate, con la config del proyecto. */
async function currentState(root) {
  const config = JSON.parse(await readFile(harnessPaths(root).config, "utf8"));
  // Lo de un frente en pausa no es lo actual (FRE2, 1.4.0).
  const item = selectCurrent(await withoutPaused(root, await listWorkItems(root)));
  return { config, item, humanGate: await currentHumanGate(root, item) };
}

/**
 * `CURRENT.json`, que cada comando que cambia el trabajo deja al día. Hasta 14.x
 * escribía además `HANDOFF.md` en cada uno, para que una sesión de relevo
 * arrancara leyéndolo; sin relevo (C2, 15.0.0) el handoff es bajo demanda
 * (`renderCurrentHandoff`, `writeHandoff`).
 */
export async function generateCurrent(project = ".") {
  const root = await resolveProject(project);
  const { config, item, humanGate } = await currentState(root);
  const current = {
    $schema: "./schema/current.schema.json",
    schema_version: "1.0.0",
    updated_at: new Date().toISOString(),
    project: { name: config.project.name },
    adoption_mode: config.adoption.mode,
    status: item?.status ?? "IDLE",
    goal: item?.goal ?? t("No hay work-items abiertos; el propietario debe definir el siguiente objetivo."),
    // Lo que retiene ahora el Human-Gate de su initiative: una pregunta respondida no lo hace (#72).
    human_gate: humanGate,
    work_item_id: item?.id ?? null,
  };
  await writeJsonAtomic(harnessPaths(root).current, current);
  return { current };
}

/** El handoff del estado actual, calculado en el momento: `nilo context`. */
export async function renderCurrentHandoff(project = ".") {
  const root = await resolveProject(project);
  const { config, item, humanGate } = await currentState(root);
  return renderHandoff(config.project.name, config.paths.docs, item, humanGate);
}

/** `nilo generate --handoff`: escribe `HANDOFF.md` cuando alguien lo pide, no en cada comando. */
export async function writeHandoff(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const handoff = await renderCurrentHandoff(root);
  const temporary = `${paths.handoff}.next`;
  if (await exists(temporary)) throw new Error(t`Existe un handoff temporal sin reconciliar: ${temporary}`);
  await createFileSafely(temporary, handoff);
  await rename(temporary, paths.handoff);
  return { path: ".Nilo/HANDOFF.md", handoff };
}
