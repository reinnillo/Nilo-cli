import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

const real = (path) => { try { return realpathSync(path); } catch { return null; } };

/**
 * Lo que dentro del proyecto dice qué puede hacer un agente (PX2, 1.8.0), de sólo
 * lectura para quien trabaja encerrado: un hook que dejara aquí lo correría después la
 * sesión del propietario, sin encierro. Las carpetas de cada CLI van enteras, para que
 * tampoco se pueda crear el ajuste que falta, y sus subcarpetas (skills, agentes) siguen
 * escribibles. Un `.mcp.json` que no existe no se puede impedir sin crearlo: ése, y lo
 * que git ejecuta por su configuración, los ve la comparación al terminar el turno.
 *
 * Lo aplica quien ve el proyecto desde fuera de una sesión del propietario: el encierro
 * del chat y el Docker del proyecto (DK1, 1.8.0). En orden: lo de dentro va después.
 */
export async function projectGuards(root) {
  const guards = [];
  for (const folder of [".claude", ".codex"]) {
    const path = join(root, folder);
    if (real(path) !== path) continue;
    if (folder === ".claude") for (const name of ["skills", "agents", "commands"]) await mkdir(join(path, name), { recursive: true });
    const inner = (await readdir(path, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && entry.name !== "hooks");
    guards.push({ path, writable: false }, ...inner.map((entry) => ({ path: join(path, entry.name), writable: true })));
  }
  for (const path of [join(root, ".mcp.json"), join(root, ".git", "hooks")]) if (existsSync(path)) guards.push({ path, writable: false });
  return guards;
}
