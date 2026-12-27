import { readFile, readdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ACCOUNT_CREDENTIALS, accountFile, namedAccounts } from "#autonomy/machine";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { containsSensitiveMaterial } from "#core/untrusted-text";
import { claudeFolderOwner, claudeHome } from "#knowledge/claude-notes";
import { MEMORY_INDEX, MEMORY_TYPES, closestMemory, memoryEntries, memoryPaths, parseMemoryEntry, providerEntry, renderMemoryEntry, showMemory } from "#knowledge/memory";
import { applyMemoryTransaction } from "#knowledge/memory-transaction";

/**
 * Lo que Claude guardó en su carpeta antes de que su memoria fuera la del proyecto (ME2, 1.8.2). `nilo memory:import`
 * encuentra las notas de este proyecto y de sus carpetas, pasa las que la memoria no tiene y da a juzgar las que se
 * parecen o se llaman igual; `memory:import:finish` aplica lo que se juzgó. Una contradicción no la resuelve nadie más
 * que el propietario: se le pregunta, y su respuesta queda escrita. Cada nota acaba con su destino, el traslado guarda
 * el texto de todas y `memory:import:restore` lo deshace.
 *
 * Los originales no se tocan: están fuera del proyecto y desde ME1 ya no los lee nadie.
 */

const importsDirectory = (root) => join(harnessPaths(root).runtime, "memory-imports");
const importPath = (root, id) => join(importsDirectory(root), `${id}.json`);
const IMPORT_ID = /^import-[a-f0-9-]{36}$/;
const RESPONSE = ".Nilo/runtime/planning/memory-import-response.json";
const locked = (root, operation) => withLock(harnessPaths(root).locks, "memory-import", operation);
const importError = (code, detail) => Object.assign(new Error(`${code}: ${detail}`), { code });
const absent = (value) => (error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return value; throw error; };

/** Las carpetas de configuración de Claude Code que se usan en esta máquina: la del entorno, la de siempre y la de cada cuenta. */
async function claudeHomes(env) {
  const { CLAUDE_CONFIG_DIR: _own, ...without } = env;
  const homes = [claudeHome(env), claudeHome(without)];
  for (const account of (await namedAccounts(env)).filter((entry) => entry.provider === "claude")) {
    const folder = (await accountFile("claude", account.name, env)).values[ACCOUNT_CREDENTIALS.claude.folder];
    if (folder) homes.push(folder);
  }
  return [...new Set(homes)];
}

/** Las carpetas de memoria de Claude de este proyecto (`own`) y las que podrían ser de otro (`unclear`). */
export async function claudeMemoryFolders(root, env = process.env) {
  const found = { own: [], unclear: [] };
  for (const home of await claudeHomes(env)) {
    const projects = join(home, "projects");
    for (const slug of await readdir(projects).catch(absent([]))) {
      const { own } = await claudeFolderOwner(root, slug, projects);
      if (own === false) continue;
      const directory = join(projects, slug, "memory");
      const files = (await readdir(directory).catch(absent([]))).filter((name) => /\.md$/i.test(name)).sort();
      if (files.length) found[own ? "own" : "unclear"].push({ directory, files });
    }
  }
  return found;
}

async function imports(root) {
  const names = (await readdir(importsDirectory(root)).catch(absent([]))).filter((name) => IMPORT_ID.test(name.replace(/\.json$/, "")));
  const records = await Promise.all(names.map((name) => readJson(join(importsDirectory(root), name))));
  return records.sort((left, right) => left.started_at.localeCompare(right.started_at));
}

/** Una nota antigua como entrada: con lo que trae, y si le falta la descripción, la primera línea de lo que dice. */
function oldEntry(text, file) {
  const parsed = parseMemoryEntry(text, file);
  if (!parsed.body.trim()) return null;
  const first = parsed.body.split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean) ?? file;
  const description = (parsed.description && parsed.description !== parsed.name ? parsed.description : first).replace(/\s+/g, " ").trim();
  const short = description.length > 200 ? `${description.slice(0, 199)}…` : description;
  return providerEntry(renderMemoryEntry({ ...parsed, type: MEMORY_TYPES.includes(parsed.type) ? parsed.type : "project", description: short, sources: [], stale: null }), file);
}

const plain = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const says = (entry) => `${plain(entry.description)}\n${plain(entry.body)}`;
const day = (date) => date.toISOString().slice(0, 10);

/** Aplica escrituras de entradas como una transacción y anota, para deshacerlas, lo que había y lo que quedó. */
async function applyWrites(root, record, writes) {
  if (!writes.length) return;
  const directory = memoryPaths(root).directory;
  const changes = [];
  for (const { file, text } of writes) {
    const before = await readFile(join(directory, file), "utf8").catch(absent(null));
    changes.push({ file, before, after: sha256(text), text });
  }
  await applyMemoryTransaction(root, { id: `memory-${randomUUID()}`, inputs: changes.map(({ file, before }) => ({ file, sha256: before === null ? null : sha256(before) })),
    outputs: changes.map(({ file, text }) => ({ file, text })) });
  for (const { file, before, after } of changes) {
    const known = record.changes.find((change) => change.file === file);
    // Deshacer vuelve a lo de antes del traslado, no a lo de antes del último paso.
    if (known) known.after = after; else record.changes.push({ file, before, after });
  }
}

/** Las líneas del índice antiguo que enlazan una nota que no está: lo que decían sólo queda ahí. */
const orphanLines = (index, files) => index.split(/\r?\n/).filter((line) => {
  const [, file] = /\]\(([^)\s]+\.md)\)/i.exec(line) ?? [];
  return file && !files.includes(file.replace(/^\.\//, ""));
});

/**
 * `nilo memory:import`: pasa lo que la memoria no tiene y deja por juzgar lo que se parece. Con un traslado a medias
 * devuelve lo que le falta; una nota ya tratada, sin cambios, no vuelve.
 */
export async function importClaudeMemory({ project = ".", env = process.env, now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return locked(root, async () => {
    const previous = await imports(root);
    const open = previous.find((record) => record.status === "waiting");
    if (open) return report(root, open);
    const treated = new Set(previous.filter((record) => record.status !== "restored").flatMap((record) => [...record.notes, ...record.indexes].map((file) => `${file.path}\n${file.sha256}`)));
    const { own, unclear } = await claudeMemoryFolders(root, env);
    const record = { id: `import-${randomUUID()}`, started_at: now().toISOString(), status: "started", notes: [], changes: [], indexes: [], orphan_lines: [], unclear: unclear.map((folder) => folder.directory) };
    const incoming = [];
    for (const { directory, files } of own) {
      for (const file of files) {
        const path = join(directory, file);
        const text = await readFile(path, "utf8");
        const note = { path, sha256: sha256(text), text };
        if (treated.has(`${path}\n${note.sha256}`)) continue;
        if (file === MEMORY_INDEX) {
          record.indexes.push({ path, sha256: note.sha256 });
          for (const line of orphanLines(text, files)) record.orphan_lines.push({ path, line: containsSensitiveMaterial(line) ? t("(línea con un secreto: no se enseña)") : line.trim() });
          continue;
        }
        // De una nota con un secreto se dice cuál es, y no se guarda ni su texto.
        if (containsSensitiveMaterial(text)) { record.notes.push({ path, sha256: note.sha256, outcome: "withheld" }); continue; }
        const entry = oldEntry(text, file);
        if (!entry) { record.notes.push({ ...note, outcome: "discarded", reason: t("está vacía") }); continue; }
        incoming.push({ ...note, entry: { ...entry, updated: entry.updated ?? day((await stat(path)).mtime) } });
      }
    }
    // De la más nueva a la más vieja: si dos carpetas dicen lo mismo, la que entra es la última que se escribió.
    incoming.sort((left, right) => right.entry.updated.localeCompare(left.entry.updated) || (left.path < right.path ? -1 : 1));
    const accepted = [];
    for (const { entry, ...note } of incoming) {
      const near = [...accepted.filter((other) => other.name === entry.name || says(other) === says(entry)).map((other) => ({ name: other.name, same: says(other) === says(entry) })),
        ...(await closestMemory(root, entry)).map(({ name, body, description }) => ({ name, same: says({ description, body }) === says(entry) }))];
      const same = near.find((other) => other.same);
      if (same) record.notes.push({ ...note, name: entry.name, outcome: "same", into: same.name });
      else if (near.length) record.notes.push({ ...note, name: entry.name, outcome: null, near: [...new Set(near.map((other) => other.name))] });
      else {
        accepted.push(entry);
        record.notes.push({ ...note, name: entry.name, outcome: "added", into: entry.name });
      }
    }
    if (!record.notes.length && !record.orphan_lines.length) return { status: "nothing", ...(unclear.length ? { unclear: record.unclear } : {}) };
    await writeJsonAtomic(importPath(root, record.id), record);
    await applyWrites(root, record, accepted.map((entry) => ({ file: `${entry.name}.md`, text: renderMemoryEntry(entry) })));
    record.status = record.notes.some((note) => note.outcome === null) ? "waiting" : "completed";
    await writeJsonAtomic(importPath(root, record.id), record);
    return report(root, record);
  });
}

const listed = (note) => ({ path: note.path, ...(note.name ? { name: note.name } : {}), ...(note.into && note.into !== note.name ? { into: note.into } : {}), ...(note.reason ? { reason: note.reason } : {}) });
const withOutcome = (record, outcome) => record.notes.filter((note) => note.outcome === outcome).map(listed);

/** Qué fue de cada nota; de las que faltan, su texto y el de las que se le parecen, para juzgarlas. */
async function report(root, record) {
  const pending = record.notes.map((note, index) => ({ note, index })).filter(({ note }) => note.outcome === null);
  const names = [...new Set(pending.flatMap(({ note }) => note.near))];
  const known = new Set((await memoryEntries(root)).filter((entry) => !entry.withheld).map((entry) => entry.name));
  const readable = names.filter((name) => known.has(name));
  const current = new Map((readable.length ? (await showMemory({ project: root, names: readable })).entries : []).map((entry) => [entry.name, entry]));
  const asked = pending.filter(({ note }) => note.question);
  return { status: record.status, id: record.id,
    ...Object.fromEntries(["added", "same", "merged", "discarded", "withheld"].map((outcome) => [outcome, withOutcome(record, outcome)]).filter(([, notes]) => notes.length)),
    ...(record.orphan_lines.length ? { index_lines_without_note: record.orphan_lines } : {}),
    ...(record.unclear.length ? { unclear: record.unclear } : {}),
    ...(asked.length ? { ask_owner: asked.map(({ note, index }) => ({ note: index, question: note.question })) } : {}),
    ...(pending.length ? { to_judge: pending.map(({ note, index }) => ({ note: index, name: note.name, path: note.path, says: note.text,
      similar: note.near.map((name) => ({ name, description: current.get(name)?.description, body: current.get(name)?.body, updated: current.get(name)?.updated ?? null })) })),
    finish: `nilo memory:import:finish --response ${RESPONSE}`, guide: "knowledge-placement" } : {}),
    restore: `nilo memory:import:restore --id ${record.id}` };
}

const DECISIONS = Object.freeze(["add", "same", "merge", "discard", "contradiction"]);

/** Un juicio, comprobado: qué se decide de qué nota, y lo que esa decisión necesita. */
function checkedDecision(record, item) {
  const note = Number.isInteger(item?.note) ? record.notes[item.note] : null;
  if (!note || note.outcome !== null) throw importError("MEMORY-IMPORT-RESPONSE", t`${item?.note} no es una nota por juzgar de este traslado`);
  if (!DECISIONS.includes(item.decision)) throw importError("MEMORY-IMPORT-RESPONSE", t`decision es una de ${DECISIONS.join(", ")}`);
  if (item.decision === "contradiction") {
    if (!plain(item.question)) throw importError("MEMORY-IMPORT-RESPONSE", t("una contradicción lleva question: la pregunta para el propietario, en palabras corrientes"));
    return { note, item };
  }
  if (!plain(item.reason)) throw importError("MEMORY-IMPORT-RESPONSE", t("cada decisión lleva reason: por qué"));
  if (note.question && !plain(item.owner_answer)) throw importError("MEMORY-IMPORT-ASK-OWNER", t`la nota ${item.note} se contradice con la memoria: la decide el propietario. Pregúntale y pon su respuesta en owner_answer`);
  if (["same", "merge"].includes(item.decision) && !note.near.includes(item.into)) throw importError("MEMORY-IMPORT-RESPONSE", t`into es una de las que se le parecen: ${note.near.join(", ")}`);
  if (item.decision === "merge" && (!plain(item.description) || !plain(item.body))) throw importError("MEMORY-IMPORT-RESPONSE", t("merge lleva description y body: cómo queda la entrada con lo que dicen las dos"));
  return { note, item };
}

/** `nilo memory:import:finish --response RUTA`: aplica lo juzgado. Puede ir por partes; lo que falte sigue pendiente. */
export async function finishMemoryImport({ project = ".", response, now = () => new Date() } = {}) {
  const root = await resolveProject(project);
  return locked(root, async () => {
    const record = (await imports(root)).find((entry) => entry.id === response?.import_id);
    if (!record || record.status !== "waiting") throw importError("MEMORY-IMPORT-NOT-FOUND", t("no hay un traslado por juzgar con ese import_id: nilo memory:import lo da"));
    if (!Array.isArray(response.notes) || !response.notes.length) throw importError("MEMORY-IMPORT-RESPONSE", t("notes lleva un juicio por nota"));
    const checked = response.notes.map((item) => checkedDecision(record, item));
    if (new Set(checked.map(({ note }) => note)).size !== checked.length) throw importError("MEMORY-IMPORT-RESPONSE", t("cada nota se juzga una vez"));
    const entries = await memoryEntries(root);
    const writes = new Map();
    for (const { note, item } of checked) {
      if (item.decision === "add") {
        const entry = { ...oldEntry(note.text, `${note.name}.md`), name: item.name ?? note.name };
        if (entries.some((other) => other.name === entry.name) || writes.has(`${entry.name}.md`)) throw importError("MEMORY-IMPORT-RESPONSE", t`ya hay una entrada ${entry.name}: da otro nombre en name, o júzgala con same o merge`);
        const text = renderMemoryEntry({ ...entry, ...(plain(item.description) ? { description: plain(item.description) } : {}), updated: entry.updated ?? day(now()) });
        providerEntry(text, `${entry.name}.md`);
        writes.set(`${entry.name}.md`, text);
      }
      if (item.decision === "merge") {
        const target = entries.find((entry) => entry.name === item.into);
        if (!target || writes.has(target.file)) throw importError("MEMORY-IMPORT-RESPONSE", t`${item.into} se une una vez por entrega: junta en un solo texto lo que dicen todas`);
        const kept = parseMemoryEntry(await readFile(join(memoryPaths(root).directory, target.file), "utf8"), target.file);
        const text = renderMemoryEntry({ ...kept, description: plain(item.description), body: String(item.body).trim(), updated: day(now()) });
        if (containsSensitiveMaterial(text)) throw importError("MEMORY-SENSITIVE", t("la entrada lleva un secreto: la memoria nombra dónde está, nunca su valor"));
        providerEntry(text, target.file);
        writes.set(target.file, text);
      }
    }
    await applyWrites(root, record, [...writes].map(([file, text]) => ({ file, text })));
    for (const { note, item } of checked) {
      if (item.decision === "contradiction") { note.question = plain(item.question); continue; }
      Object.assign(note, { outcome: { add: "added", same: "same", merge: "merged", discard: "discarded" }[item.decision], reason: plain(item.reason),
        ...(item.decision === "add" ? { into: item.name ?? note.name } : item.into ? { into: item.into } : {}), ...(plain(item.owner_answer) ? { owner_answer: plain(item.owner_answer) } : {}) });
    }
    if (!record.notes.some((note) => note.outcome === null)) record.status = "completed";
    await writeJsonAtomic(importPath(root, record.id), record);
    return report(root, record);
  });
}

/** `nilo memory:import:restore --id ID`: la memoria vuelve a como estaba antes del traslado. No pisa lo que se cambió después. */
export async function restoreMemoryImport({ project = ".", id, now = () => new Date() } = {}) {
  if (typeof id !== "string" || !IMPORT_ID.test(id)) throw importError("MEMORY-IMPORT-ID", t("--id es el de un traslado (import-…), como lo dio memory:import"));
  const root = await resolveProject(project);
  return locked(root, async () => {
    const record = await readJson(importPath(root, id)).catch(absent(null));
    if (!record) throw importError("MEMORY-IMPORT-NOT-FOUND", t`no hay un traslado ${id}`);
    if (record.status !== "restored") {
      const directory = memoryPaths(root).directory;
      const changed = [];
      for (const change of record.changes) {
        const text = await readFile(join(directory, change.file), "utf8").catch(absent(null));
        if (text === null || sha256(text) !== change.after) changed.push(change.file);
      }
      if (changed.length) throw importError("MEMORY-IMPORT-RESTORE-CONFLICT", t`${changed.join(", ")} cambió después del traslado: no se deshace, para no perder ese cambio`);
      if (record.changes.length) {
        await applyMemoryTransaction(root, { id: `restore-${randomUUID()}`, inputs: record.changes.map(({ file, after }) => ({ file, sha256: after })),
          outputs: record.changes.filter(({ before }) => before !== null).map(({ file, before }) => ({ file, text: before })) });
      }
      Object.assign(record, { status: "restored", restored_at: now().toISOString() });
      await writeJsonAtomic(importPath(root, id), record);
    }
    return { status: "restored", id };
  });
}

/** `nilo memory:import:list`: los traslados, con qué fue de cada nota. */
export async function memoryImportList({ project = "." } = {}) {
  const records = await imports(await resolveProject(project));
  return { imports: records.map((record) => ({ id: record.id, status: record.status, at: record.started_at,
    ...Object.fromEntries(["added", "same", "merged", "discarded", "withheld"].map((outcome) => [outcome, withOutcome(record, outcome)]).filter(([, notes]) => notes.length)),
    ...(record.notes.some((note) => note.outcome === null) ? { to_judge: record.notes.filter((note) => note.outcome === null).length } : {}),
    ...(record.orphan_lines.length ? { index_lines_without_note: record.orphan_lines } : {}) })) };
}

/**
 * La propuesta en `next`: al instalar o al actualizar a 1.8.2, si hay notas de Claude de este proyecto fuera de la
 * memoria, queda pendiente, y se propone una sola vez a la sesión del propietario.
 */
export const MEMORY_IMPORT_REVIEW_FILE = ".Nilo/runtime/memory-imports/review.json";
const reviewPath = (root) => join(root, MEMORY_IMPORT_REVIEW_FILE);

export async function memoryImportNotice(root) {
  if (!(await readJson(reviewPath(root)).catch(absent(null)))?.pending) return null;
  return { message: t("Claude tenía notas de este proyecto en su propia carpeta, que ya no se lee. Tráelas a la memoria del proyecto, juzga las que se parecen a las que hay y pregunta juntas al propietario las que se contradicen; después cuéntale qué pasó, qué no y por qué."),
    command: "nilo memory:import", report: "nilo memory:import:list", guide: "knowledge-placement" };
}

export async function acknowledgeMemoryImport(root, now = new Date()) {
  return locked(root, async () => {
    if ((await readJson(reviewPath(root)).catch(absent(null)))?.pending) await writeJsonAtomic(reviewPath(root), { pending: false, proposed_at: now.toISOString() });
  });
}

/** Al instalar: si hay notas que traer y nadie lo propuso aún, queda pendiente. */
export async function proposeMemoryImport(root, env = process.env) {
  if (!(await exists(reviewPath(root))) && await claudeNotesOutside(root, env)) await writeJsonAtomic(reviewPath(root), { pending: true });
}

/** ¿Tiene Claude notas de este proyecto fuera de su memoria? */
export async function claudeNotesOutside(root, env = process.env) {
  const { own } = await claudeMemoryFolders(root, env);
  return own.some(({ files }) => files.length > 0);
}
