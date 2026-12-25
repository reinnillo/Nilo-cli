import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Pide por la puerta del encierro lo que un comando de Nilo no puede hacer dentro (DC1, 1.8.0), y devuelve su código de salida. */
export function askDoor(program, args, cwd = ".") {
  const { status } = spawnSync(process.execPath, [fileURLToPath(new URL("./ask.mjs", import.meta.url)), program, ...args], { cwd: resolve(cwd), stdio: "inherit" });
  return status ?? 1;
}
