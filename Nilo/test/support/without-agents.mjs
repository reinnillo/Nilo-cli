import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Las pruebas del fichero que lo importa corren en una máquina sin agentes (PB1, 1.7.4): un comando que mira si hay
 * una `claude` o una `codex` encuentra una que no responde, haya o no una de verdad instalada. Quien necesita que
 * contesten usa `fakeClis` (`fake-cli.mjs`), que va delante.
 */
const directory = mkdtempSync(join(tmpdir(), "nilo-maquina-sin-agentes-"));
for (const name of ["claude", "codex"]) {
  if (process.platform === "win32") writeFileSync(join(directory, `${name}.cmd`), `@echo ${name}: no instalada en esta prueba 1>&2\r\n@exit /b 127\r\n`);
  else {
    writeFileSync(join(directory, name), `#!/bin/sh\necho "${name}: no instalada en esta prueba" >&2\nexit 127\n`);
    chmodSync(join(directory, name), 0o755);
  }
}
process.env.PATH = [directory, process.env.PATH ?? ""].join(delimiter);
process.on("exit", () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* la usa aún un proceso de la prueba */ } });
