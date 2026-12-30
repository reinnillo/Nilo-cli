import { join } from "node:path";
import { isSecretName } from "#chat/secrets";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { installationRepositories, scmProviderName } from "#core/scm";
import { t } from "#core/texts";
import { mountRevision } from "#execution/block-tree";
import { parseCommand } from "#execution/command-line";
import { unownedPaths } from "#work/unowned-changes";

/**
 * En qué se distingue el proyecto de la copia donde se juzga (JU1, 1.8.4). La copia es lo guardado más lo de las units del
 * bloque: lo que nadie guardó y no es de ninguna tarea se queda fuera, a propósito, y una prueba que lo necesita falla por eso.
 * Hasta 1.8.3 nadie lo decía: como a la base le faltaba lo mismo, el rojo salía por antiguo y la tarea se aprobaba.
 *
 * Con algo fuera, un rojo se corre una vez más con ello puesto. Esa ejecución nunca aprueba: si pasa, dice qué falta guardar.
 */

/** Cuántos se nombran en un mensaje; el registro los lleva todos. */
const NAMED = 10;

/** Lo que el proyecto tiene sin guardar y no es de ninguna tarea viva. */
export const unsavedOutside = (root) => unownedPaths(root).then((paths) => paths ?? []);

/** Corre `run(ruta)` en la copia del bloque con lo de fuera puesto. `changes`: lo que la copia ya lleva de sus units. */
export async function withUnsaved(root, { changes, unsaved, outputs = [], commands = [] }, run) {
  const tree = await mountRevision(root, { revision: "HEAD", current: [...new Set([...changes, ...unsaved])], outputs, commands });
  try { return await run(tree.path); } finally { await tree.release(); }
}

/** Lo que nombra `command` y está en `tree` pero no en `base`: ficheros, carpetas o un paquete que la entrega creó. */
export async function absentInBase(command, { tree, base, created = [] }) {
  const { args } = parseCommand(command);
  const names = args.map((value) => value.replace(/^--?[\w-]+=/, "")).filter((value) => value && !value.startsWith("-"));
  const absent = [];
  for (const name of names) {
    if (!/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(name) && await exists(join(tree, name)) && !(await exists(join(base, name)))) absent.push(name);
  }
  for (const path of created.filter((entry) => /(?:^|\/)package\.json$/.test(entry))) {
    const { name } = await readJson(join(tree, path)).catch(() => ({}));
    if (name && names.includes(name) && !(await exists(join(base, path)))) absent.push(name);
  }
  return [...new Set(absent)];
}

const quoted = (path) => (/^[\w@%+=:,./-]+$/.test(path) ? path : `"${path}"`);

/** La orden que guarda `paths`, por repositorio; sin git, la de una tarea que los lleve. */
function saveCommand(root, paths) {
  if (scmProviderName(root) !== "git" && installationRepositories(root).length === 1) return `nilo work:quick --goal TEXT ${paths.map((path) => `--file ${quoted(path)}`).join(" ")} --test COMMAND`;
  const prefixes = installationRepositories(root).map((entry) => entry.prefix).sort((left, right) => right.length - left.length);
  const groups = new Map();
  for (const path of paths) {
    const prefix = prefixes.find((entry) => !entry || path.startsWith(`${entry}/`)) ?? "";
    groups.set(prefix, [...(groups.get(prefix) ?? []), quoted(prefix ? path.slice(prefix.length + 1) : path)]);
  }
  return [...groups].map(([prefix, own]) => { const git = prefix ? `git -C ${quoted(prefix)}` : "git"; return `${git} add -- ${own.join(" ")} && ${git} commit -m TEXT`; }).join(" && ");
}

/** Lo que falta guardar, para quien lo tiene que decidir: los ficheros, la orden y por qué. Un fichero con claves no se guarda: se ignora. */
export function unsavedNotice(root, paths) {
  const secrets = paths.filter((path) => isSecretName(path.split("/").at(-1)));
  const files = paths.filter((path) => !secrets.includes(path));
  const some = (list) => list.slice(0, NAMED).join(", ") + (list.length > NAMED ? t` y ${list.length - NAMED} más` : "");
  return { command: files.length ? saveCommand(root, files.slice(0, NAMED)) : `git status`,
    why: t("se juzga en una copia con lo guardado y lo de la tarea, y la prueba sólo pasa con lo que el proyecto tiene sin guardar y no es de ninguna tarea.")
      + (files.length ? t` Guarda lo que sea del proyecto: ${some(files)}.` : "")
      + (secrets.length ? t` ${some(secrets)} parece llevar claves: no lo guardes, añádelo a .gitignore y entrará solo.` : "") };
}
