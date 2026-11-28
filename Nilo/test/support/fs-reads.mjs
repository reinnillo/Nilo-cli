import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

/**
 * Precarga (`node --import`) que cuenta las operaciones de fichero sobre `.Nilo`
 * de un proceso y las informa al salir por stderr: `NILO_FS_READS=<n>`. La usa
 * la prueba de que una decisión de `next` no paga la historia del proyecto
 * (N1, 1.0.25): contar lecturas es determinista, el reloj de una máquina no.
 */
let count = 0;
const counted = (path) => String(path).replaceAll("\\", "/").includes("/.Nilo/");
for (const name of ["readFile", "readdir", "access", "stat", "open"]) {
  const original = fsp[name];
  fsp[name] = function (path, ...rest) { if (counted(path)) count += 1; return original.call(this, path, ...rest); };
}
for (const name of ["readFileSync", "readdirSync", "statSync", "existsSync"]) {
  const original = fs[name];
  fs[name] = function (path, ...rest) { if (counted(path)) count += 1; return original.call(this, path, ...rest); };
}
syncBuiltinESMExports();
process.on("exit", () => process.stderr.write(`NILO_FS_READS=${count}\n`));
