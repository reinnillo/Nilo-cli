import { readFile } from "node:fs/promises";
import { usageError } from "#core/error-class";
import { INITIATIVE_SLUG, NOTE_ID, describePattern, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { t } from "#core/texts";
import { citeSources } from "#knowledge/entry-files";
import { assertNotesLinkable } from "#knowledge/notes";

const DECLARATION_KEYS = Object.freeze(["id", "title", "summary", "sources", "note"]);

/**
 * Lo investigado de donde nace un frente (SES2, 1.4.0), p. ej. al convertir una
 * consulta en trabajo: las fuentes que lo respaldan, citadas con su contenido
 * como las de una nota, o la nota abierta que lo guarda entero. Así el trabajo
 * empieza desde ahí y no se vuelve a investigar.
 */
async function researched(root, value) {
  if (value.sources !== undefined && (!Array.isArray(value.sources) || value.sources.some((path) => typeof path !== "string" || !path.trim()))) {
    throw new Error(t("STREAM-INVALID: sources es la lista de rutas que respaldan lo investigado"));
  }
  if (value.note !== undefined && (typeof value.note !== "string" || !NOTE_ID.test(value.note))) {
    throw new Error(t`STREAM-INVALID: note es el número de la nota que guarda lo investigado: ${describePattern(NOTE_ID)}`);
  }
  const sources = value.sources?.length ? await citeSources(root, value.sources, { own: ".Nilo/work", ownLabel: t("el propio plan"),
    fail: (code, detail) => new Error(`STREAM-${code}: ${detail}`) }) : [];
  if (value.note) await assertNotesLinkable(root, [value.note]);
  return { ...(sources.length ? { sources } : {}), ...(value.note ? { note: value.note } : {}) };
}

/** Registro explícito de los pedidos; las initiatives anteriores no se migran a ciegas. */
export async function readStreams(project = ".") {
  const root = await resolveProject(project); const path = harnessPaths(root).streams;
  if (!(await exists(path))) return { schema_version: "1.0.0", streams: [] };
  const registry = JSON.parse(await readFile(path, "utf8"));
  if (registry.schema_version !== "1.0.0" || !Array.isArray(registry.streams)) throw new Error(t("STREAM-REGISTRY-INVALID: registro de frentes inválido"));
  return registry;
}

/** Prepara la declaración sin escribir, también para --dry-run. */
export async function prepareStream(project, declaration, { summary = null, sessionId = null, registry: givenRegistry = null } = {}) {
  const value = typeof declaration === "string" ? { id: declaration } : declaration;
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string" || !INITIATIVE_SLUG.test(value.id)) {
    throw new Error(t("STREAM-REQUIRED: placement.stream necesita un slug o { id, title }"));
  }
  if (Object.keys(value).some((key) => !DECLARATION_KEYS.includes(key))) throw new Error(t`STREAM-INVALID: placement.stream sólo admite ${DECLARATION_KEYS.join(", ")}`);
  if (value.summary !== undefined && (typeof value.summary !== "string" || !value.summary.trim())) throw usageError(t("STREAM-INVALID: summary debe ser texto no vacío"));
  const registry = givenRegistry ?? await readStreams(project);
  const existing = registry.streams.find((stream) => stream.id === value.id);
  if (existing) {
    if (value.title !== undefined && value.title !== existing.title) throw new Error(t`STREAM-TITLE-MISMATCH: el frente ${value.id} ya se llama ${existing.title}`);
    return { registry, stream: existing, created: false };
  }
  if (registry.streams.some((stream) => stream.id.toLowerCase() === value.id.toLowerCase())) throw new Error(t`STREAM-ID-COLLISION: ya existe un frente con ese id: ${value.id}`);
  if (typeof value.title !== "string" || value.title.trim().length < 3) throw new Error(t("STREAM-TITLE-REQUIRED: la primera declaración de placement.stream necesita title"));
  const origin = { summary: value.summary?.trim() ?? summary ?? value.title.trim(), session: sessionId, ...(await researched(await resolveProject(project), value)) };
  const stream = { id: value.id, title: value.title.trim(), origin, created_at: new Date().toISOString(), status: "active" };
  return { registry: { ...registry, streams: [...registry.streams, stream] }, stream, created: true };
}

export async function saveStreams(project, registry) {
  const root = await resolveProject(project);
  await writeJsonAtomic(harnessPaths(root).streams, registry);
}

export async function acknowledgeStreamNotice(project) {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const registry = await readStreams(root);
    if (registry.legacy_notice_pending) await saveStreams(root, { ...registry, legacy_notice_pending: false });
  });
}
