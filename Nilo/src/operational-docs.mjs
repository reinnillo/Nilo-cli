import { join } from "node:path";
import { createFileSafely } from "./files.mjs";

// Estas vistas son propiedad de su proceso, no del instalador ni de la
// exploración. Sólo se materializan cuando el estado que resumen ya existe.
export async function ensureOperationalDocument(root, docsRoot, name, body) {
  return createFileSafely(join(root, docsRoot, name), body);
}

export function statusDocument(item) {
  return `# Estado operativo\n\nFuente: `.Nilo/work/queue/`.\n\n- Work-item: \`${item.id}\`\n- Estado: \`${item.status}\`\n- Objetivo: ${item.goal}\n`;
}

export function roadmapDocument(initiatives) {
  return `# Roadmap\n\nFuente: `.Nilo/work/work-plan.json`.\n\n${initiatives.map((x) => `- \`${x.id}\`: ${x.title ?? "sin título"} (${x.status})`).join("\n")}\n`;
}

export function testingDocument(plan) {
  return `# Evidencia de testing\n\nFuente: \`${plan.path ?? ".Nilo/runtime/quality"}\`.\n\n- Work-item: \`${plan.work_item_id ?? "desconocido"}\`\n- Riesgo: \`${plan.risk ?? "desconocido"}\`\n`;
}
