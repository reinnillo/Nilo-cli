import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { redactRecord, redactSecrets } from "#execution/redact-secrets";

/**
 * Lo que `upgrade` hace al llevar un proyecto a 1.8.5 (SE2): la salida que versiones anteriores guardaron tal cual en
 * `.Nilo/runtime/` queda con las claves tapadas, como se escribe desde entonces. Sólo se reescribe lo que llevaba alguna, y
 * sin pasar por el backup del upgrade (`backup: false`), que las volvería a guardar.
 */

/** Dónde quedaba: el registro de cada orden, y lo que dijo cada sesión desatendida y cada trabajo de otro agente. */
const COMMANDS = ["execution", "runs"];
const SESSIONS = ["unattended", "external"];
const SAID = /^(?:stdout|stderr)(?:-before-reminder)?\.log$/;

const listed = (directory) => readdir(directory).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return []; throw error; });
/** De un registro de publicación, la salida: lo demás lo escribió Nilo. */
const deployEntry = (entry) => (typeof entry?.output === "string" ? { ...entry, output: redactSecrets(entry.output), ...(entry.reason ? { reason: redactSecrets(entry.reason) } : {}) } : entry);
const inJson = (redact) => (text) => {
  let value;
  // Un registro que no se puede leer no se arregla aquí.
  try { value = JSON.parse(text); } catch { return text; }
  const clean = redact(value);
  return JSON.stringify(clean) === JSON.stringify(value) ? text : `${JSON.stringify(clean, null, 2)}\n`;
};

export async function rawOutputs(root) {
  const { runtime } = harnessPaths(root);
  const files = (await listed(join(runtime, ...COMMANDS))).filter((name) => name.endsWith(".json")).map((name) => [[...COMMANDS, name], inJson(redactRecord)]);
  for (const area of SESSIONS) for (const id of await listed(join(runtime, area))) {
    for (const name of await listed(join(runtime, area, id))) if (SAID.test(name)) files.push([[area, id, name], redactSecrets]);
  }
  files.push([["deploy.json"], inJson((state) => (state?.last ? { ...state, last: deployEntry(state.last) } : state))]);
  for (const initiative of await listed(join(runtime, "block-audits"))) for (const name of await listed(join(runtime, "block-audits", initiative))) {
    if (name.endsWith(".json")) files.push([["block-audits", initiative, name], inJson((record) => (Array.isArray(record?.entries)
      ? { ...record, entries: record.entries.map((entry) => (entry?.kind === "deploy" ? deployEntry(entry) : entry)) } : record))]);
  }
  const found = [];
  for (const [parts, redact] of files) {
    const text = await readFile(join(runtime, ...parts), "utf8").catch((error) => { if (["ENOENT", "EISDIR"].includes(error.code)) return null; throw error; });
    const clean = text === null ? null : redact(text);
    if (clean !== text) found.push({ relative_path: `.Nilo/runtime/${parts.join("/")}`, content: clean });
  }
  return found;
}
