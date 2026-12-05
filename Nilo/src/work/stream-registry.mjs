import { readFile } from "node:fs/promises";
import { INITIATIVE_SLUG, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";

/** Registro explícito de los pedidos; las initiatives anteriores no se migran a ciegas. */
export async function readStreams(project = ".") {
  const root = await resolveProject(project); const path = harnessPaths(root).streams;
  if (!(await exists(path))) return { schema_version: "1.0.0", streams: [] };
  const registry = JSON.parse(await readFile(path, "utf8"));
  if (registry.schema_version !== "1.0.0" || !Array.isArray(registry.streams)) throw new Error("STREAM-REGISTRY-INVALID: registro de frentes inválido");
  return registry;
}

/** Prepara la declaración sin escribir, también para --dry-run. */
export async function prepareStream(project, declaration, { summary = null, sessionId = null, registry: givenRegistry = null } = {}) {
  const value = typeof declaration === "string" ? { id: declaration } : declaration;
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string" || !INITIATIVE_SLUG.test(value.id)) {
    throw new Error("STREAM-REQUIRED: placement.stream necesita un slug o { id, title }");
  }
  if (Object.keys(value).some((key) => !["id", "title", "summary"].includes(key))) throw new Error("STREAM-INVALID: placement.stream sólo admite id, title y summary");
  if (value.summary !== undefined && (typeof value.summary !== "string" || !value.summary.trim())) throw new Error("STREAM-INVALID: summary debe ser texto no vacío");
  const registry = givenRegistry ?? await readStreams(project);
  const existing = registry.streams.find((stream) => stream.id === value.id);
  if (existing) {
    if (value.title !== undefined && value.title !== existing.title) throw new Error(`STREAM-TITLE-MISMATCH: el frente ${value.id} ya se llama ${existing.title}`);
    return { registry, stream: existing, created: false };
  }
  if (registry.streams.some((stream) => stream.id.toLowerCase() === value.id.toLowerCase())) throw new Error(`STREAM-ID-COLLISION: ya existe un frente con ese id: ${value.id}`);
  if (typeof value.title !== "string" || value.title.trim().length < 3) throw new Error("STREAM-TITLE-REQUIRED: la primera declaración de placement.stream necesita title");
  const stream = { id: value.id, title: value.title.trim(), origin: { summary: value.summary?.trim() ?? summary ?? value.title.trim(), session: sessionId },
    created_at: new Date().toISOString(), status: "active" };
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
