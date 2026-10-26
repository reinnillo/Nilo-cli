import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { INSTALLATION_MARKER, SKIP_DIRECTORIES } from "#core/project-boundary";

/**
 * Lo que `upgrade` hace con un proyecto 12.1.x al llevarlo a 12.2.0 (P3): hasta
 * 12.1.0 los hooks y el CLI tomaban por proyecto el cwd de la sesión, y cada
 * `cd` a una subcarpeta dejaba allí un `.Nilo/runtime/` (el registro de
 * subagentes, el índice, la presencia). Desde 12.2.0 nada se escribe fuera de
 * la instalación, y lo que quedó se retira aquí.
 *
 * Sólo se retira un `.Nilo/` bajo la raíz que no es una instalación y cuyo único
 * contenido es `runtime/`: estado derivado, que nadie lee ya y que el backup del
 * upgrade conserva. Uno con cualquier otra cosa es de Nilo y legítimo (la raíz
 * de un ecosistema, con `ecosystem.json`; la de gobierno, con su conocimiento) y
 * no se toca. No se entra en una instalación anidada: lo suyo es de ella. Un repo
 * anidado sí es de la instalación (U3, 16.0.0), y lo que dejó allí una sesión,
 * también.
 */
export async function strayHarnessDirectories(root) {
  const retirements = [];
  const directories = [];
  const queue = [""];
  while (queue.length) {
    const directory = queue.shift();
    const entries = await readdir(join(root, directory), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = directory ? posix.join(directory, entry.name) : entry.name;
      if (entry.name === ".Nilo") {
        if (!directory) continue;
        const contents = await readdir(join(root, path), { withFileTypes: true });
        if (contents.length !== 1 || contents[0].name !== "runtime" || !contents[0].isDirectory()) continue;
        const files = await filesBelow(root, posix.join(path, "runtime"));
        retirements.push(...files.map((file) => ({ label: "project", root, relative_path: file, path: join(root, file) })));
        directories.push(path);
        continue;
      }
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      if (existsSync(join(root, path, INSTALLATION_MARKER))) continue;
      queue.push(path);
    }
  }
  return { retirements, directories, report: { removed: directories } };
}

/** Los ficheros bajo `relativeDirectory`, relativos a `root`. */
async function filesBelow(root, relativeDirectory) {
  const files = [];
  for (const entry of await readdir(join(root, relativeDirectory), { withFileTypes: true })) {
    const path = posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(root, path));
    else files.push(path);
  }
  return files;
}
