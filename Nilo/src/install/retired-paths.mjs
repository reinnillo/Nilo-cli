import { RETIRED_ROLE_IDS } from "#agents/roles";

/**
 * Lo que Nilo instalaba o guardaba en `.Nilo/` y ya no, con la versión que lo
 * retiró (VD2, 1.7.4). Es la única lista: de ella beben la migración que lo quita
 * de su sitio y el manifest, que deja de gestionarlo esté o no todavía el fichero.
 *
 * - `directories` y `files` son estado del proyecto: la migración los archiva.
 * - `shipped` los instalaba el producto: se retiran sin archivar.
 */
export const RETIRED_PATHS = Object.freeze({
  "13.0.0": {
    directories: [".Nilo/storage", ".Nilo/connectors", ".Nilo/capabilities", ".Nilo/runtime/capabilities", ".Nilo/runtime/telemetry",
      ".Nilo/runtime/usage", ".Nilo/runtime/context", ".Nilo/runtime/knowledge-proposals", ".Nilo/knowledge/project",
      ".Nilo/knowledge/shared", ".Nilo/knowledge/imports", ".Nilo/knowledge/inventory"],
    files: [".Nilo/context.lock.json", ".Nilo/knowledge/facts.json", ".Nilo/knowledge/README.md"],
    shipped: [
      ...["quality-plan", "validation-justification", "telemetry", "usage-event", "knowledge-catalog", "knowledge-facts",
        "skill-catalog", "storage-record", "storage-config", "connector-catalog", "consumer-status"]
        .map((name) => `.Nilo/schema/${name}.schema.json`),
      ".Nilo/guides/certification.md",
      ".Nilo/guides/provisioning.md",
      // 14.0.0 (R3): la prueba activa se autoriza en el Human-Gate, sin recibo sellado.
      ".Nilo/schema/security-authorization.schema.json",
    ],
  },
  "15.0.0": {
    directories: [".Nilo/work/flash"],
    files: [],
    shipped: [".Nilo/guides/flash.md", ".Nilo/hooks/context-gate.mjs",
      // C3: el handoff es bajo demanda (nilo generate --handoff); el que quedó de 14.x es una foto vieja.
      ".Nilo/HANDOFF.md", ".Nilo/runtime/handoff-source.json",
      // C2: el hook del relevo pasa a ser el de autonomía; agents:integration escribe los nuevos.
      ".Nilo/hooks/claude-relay-hook.mjs", ".Nilo/hooks/codex-relay-hook.mjs"],
  },
  "16.0.0": {
    directories: [".Nilo/requests"],
    files: [".Nilo/knowledge/config.json"],
    shipped: [".Nilo/guides/ecosystem-requests.md", ".Nilo/hooks/claude-request-hook.mjs",
      ".Nilo/schema/request.schema.json", ".Nilo/schema/knowledge.schema.json"],
  },
  "17.0.0": { directories: [], files: [], shipped: [".Nilo/hooks/claude-index-hook.mjs"] },
});

const all = (kind) => Object.values(RETIRED_PATHS).flatMap((entry) => entry[kind]);
const FILES = new Set([...all("files"), ...all("shipped"), ...RETIRED_ROLE_IDS.flatMap((role) => [`.Nilo/prompts/${role}.md`, `.claude/agents/nilo-${role}.md`])]);
const DIRECTORIES = all("directories").map((path) => `${path}/`);

/** ¿Retiró Nilo esta ruta en alguna versión? Si una versión posterior la vuelve a instalar, manda lo que instala. */
export function isRetiredPath(path) {
  const relative = String(path).replaceAll("\\", "/");
  return FILES.has(relative) || DIRECTORIES.some((directory) => relative.startsWith(directory));
}
