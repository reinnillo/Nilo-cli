import { readFile } from "node:fs/promises";
import { exists, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { containsSensitiveMaterial } from "#core/untrusted-text";
import { providerNote } from "#knowledge/claude-notes";
import { MEMORY_DIRECTORY, MEMORY_INDEX, adoptProviderNote, checkProviderNote, memorySnapshot, providerEntry, writeMemory } from "#knowledge/memory";

/**
 * Lo que Claude guarda con su memoria oficial (ME1, 1.8.2). Escribe la nota con Write o Edit, como sabe hacerlo, y
 * Nilo la comprueba con las reglas de `memory:add` antes de que exista (`providerMemoryDecision`, en el gate de
 * escritura) y la hace suya después (`memoryHook`). `MEMORY.md` lo rehace siempre Nilo. Si Claude escribe en la
 * carpeta que usaba antes, la nota se guarda aquí y se le dice: allí no la leería nadie.
 */

const SHAPE = t("Una nota lleva delante, entre ---, name, description (una línea de hasta 200 caracteres) y metadata.type (user, feedback, project o reference), y debajo el hecho.");

/** Cómo quedaría el fichero tras la herramienta, o null si la herramienta va a fallar por su cuenta. */
export function textAfter({ name, input }, current) {
  if (name === "Write") return typeof input.content === "string" ? input.content : null;
  const edits = name === "MultiEdit" ? input.edits : name === "Edit" ? [input] : null;
  if (!Array.isArray(edits)) return null;
  let text = current;
  for (const { old_string: before, new_string: after, replace_all: all } of edits) {
    if (typeof before !== "string" || typeof after !== "string") return null;
    if (before === "" && text === null) { text = after; continue; }
    if (text === null || before === "" || !text.includes(before)) return null;
    text = all ? text.replaceAll(before, () => after) : text.replace(before, () => after);
  }
  return text;
}

const problem = (error) => String(error.code ?? "").startsWith("MEMORY-");
const deny = (reason) => ({ decision: "deny", area: "memory", reason });

/** La nota escrita en la carpeta antigua, guardada en la del proyecto. Una que ya existe aquí no se pisa: la junta quien la escribe. */
async function keepHere(root, file, text, record) {
  const entry = providerEntry(text, file);
  await checkProviderNote(root, `${entry.name}.md`, text).catch((error) => {
    if (error.code !== "MEMORY-DUPLICATE") throw error;
    throw Object.assign(new Error(t`${error.message}. La memoria del proyecto es ${MEMORY_DIRECTORY}/; actualiza esa con nilo memory:add si la tuya dice algo más`), { code: error.code });
  });
  const known = (await readFile(`${root}/${MEMORY_DIRECTORY}/${entry.name}.md`, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; })) !== null;
  if (known) return t`ya hay una entrada ${entry.name} en la memoria del proyecto (${MEMORY_DIRECTORY}/): léela con nilo memory:show ${entry.name} y, si la tuya dice algo más, actualízala con nilo memory:add`;
  if (record) await writeMemory({ project: root, name: entry.name, description: entry.description, type: entry.type, body: entry.body, topic: entry.topic ?? null });
  return t`la nota ya está guardada en ${MEMORY_DIRECTORY}/${entry.name}.md, la memoria del proyecto, y en su índice: no la escribas otra vez. Esa otra carpeta ya no se lee`;
}

/**
 * El veredicto sobre una nota que el agente escribe con sus herramientas: null si no es una nota de la memoria. En la
 * del proyecto se permite la que cumple y se deniega la que no, con lo que le falta.
 */
export async function providerMemoryDecision(root, path, tool, { record = false } = {}) {
  const note = ["Write", "Edit", "MultiEdit"].includes(tool.name) ? await providerNote(root, path) : null;
  if (!note) return null;
  const current = await readFile(note.absolute, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  const text = textAfter(tool, current);
  if (note.index) {
    if (text !== null && containsSensitiveMaterial(text)) return deny(t("MEMORY-SENSITIVE: la línea lleva un secreto: la memoria nombra dónde está, nunca su valor"));
    if (note.place === "claude") return deny(t`el índice de la memoria lo hace Nilo en ${MEMORY_DIRECTORY}/${MEMORY_INDEX} desde las notas: no hay que escribirlo`);
    return { decision: "allow", area: "memory", reason: t`${MEMORY_DIRECTORY}/${MEMORY_INDEX} lo rehace Nilo desde las notas` };
  }
  try {
    if (note.place === "claude") {
      return deny(text === null ? t`la memoria del proyecto es ${MEMORY_DIRECTORY}/, no esa carpeta: escribe ahí la nota, o con nilo memory:add` : await keepHere(root, note.file, text, record));
    }
    if (text !== null) await checkProviderNote(root, note.file, text);
    return { decision: "allow", area: "memory", reason: t`${MEMORY_DIRECTORY}/${note.file} es una nota de la memoria del proyecto` };
  } catch (error) {
    if (!problem(error)) throw error;
    return deny(`${error.message}. ${SHAPE}`);
  }
}

/** `nilo memory:hook`: el PostToolUse de una nota que Claude acaba de escribir en la memoria del proyecto. */
export async function memoryHook({ project = ".", input = {} } = {}) {
  const root = await resolveProject(project);
  const path = input.tool_input?.file_path;
  const note = typeof path === "string" ? await providerNote(root, path) : null;
  if (note?.place !== "project") return {};
  const say = (additionalContext) => ({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `Nilo: ${additionalContext}` } });
  try {
    if (note.index) {
      await memorySnapshot(root);
      return say(t`${MEMORY_INDEX} lo rehace Nilo desde las notas: cada nota guardada ya tiene su línea y lo que se escribe a mano no se conserva.`);
    }
    // La herramienta falló, o el fichero ya no está: no hay nota que guardar.
    if (!(await exists(note.absolute))) return {};
    const kept = await adoptProviderNote(root, note.file);
    return say(kept.essential ? t`la nota ${kept.name}: ${kept.essential.hint}.` : t`la nota ${kept.name} quedó en la memoria del proyecto y Nilo rehízo ${MEMORY_INDEX}: no hace falta que le añadas su línea.`);
  } catch (error) {
    if (!problem(error)) throw error;
    return say(`${error.message}. ${SHAPE}`);
  }
}
