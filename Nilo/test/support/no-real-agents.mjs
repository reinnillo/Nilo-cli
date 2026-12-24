import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Ninguna prueba puede gastar una cuenta de verdad (PB1, 1.7.4). Se carga antes de cada fichero de prueba
 * (`node --import ./test/support/no-real-agents.mjs --test …`) y pone delante en el PATH unas CLI de agente que salen
 * con error y dejan escrito quién las llamó; si hay algo escrito al terminar, el fichero falla. La CLI falsa que pide
 * una prueba (`fake-cli.mjs`) va delante de éstas. `node --test` a secas se salta la barrera.
 */
const AGENTS = ["claude", "codex"];
const HOME = join(tmpdir(), "nilo-sin-agentes");
const DAY = 24 * 60 * 60_000;
const windows = process.platform === "win32";

mkdirSync(HOME, { recursive: true });
// No se borran al salir: un proceso que la prueba dejó vivo encontraría entonces la CLI real. Los de ayer, sí.
for (const name of readdirSync(HOME)) {
  const old = join(HOME, name);
  try { if (Date.now() - statSync(old).mtimeMs > DAY) rmSync(old, { recursive: true, force: true }); } catch { /* otra prueba lo está borrando */ }
}

const directory = mkdtempSync(join(HOME, `${process.pid}-`));
const log = join(directory, "llamadas.log");
const file = basename(process.argv[1] ?? "");
for (const name of AGENTS) {
  const message = `NILO-TEST-REAL-AGENT: ${file} arranca ${name} sin poner la suya: usa fakeClis de test/support/fake-cli.mjs`;
  if (windows) writeFileSync(join(directory, `${name}.cmd`), `@echo ${name} %*>>"${log}"\r\n@echo ${message} 1>&2\r\n@exit /b 97\r\n`);
  else {
    writeFileSync(join(directory, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${log}"\necho "${message}" >&2\nexit 97\n`);
    chmodSync(join(directory, name), 0o755);
  }
}

// Sin shell, Windows sólo busca `.exe` y no vería los de arriba: las carpetas que traen uno real salen del PATH.
const real = (path) => windows && AGENTS.some((name) => existsSync(join(path, `${name}.exe`)));
process.env.PATH = [directory, ...(process.env.PATH ?? "").split(delimiter).filter((path) => path && !real(path))].join(delimiter);

// Lo que Nilo sabe de las cuentas y de la máquina vive en NILO_HOME: una prueba que no pone la suya escribía en la del propietario.
process.env.NILO_HOME = join(directory, "home");

process.on("exit", () => {
  let calls;
  try { calls = readFileSync(log, "utf8").trim().split(/\r?\n/); } catch { return; }
  process.stderr.write(`NILO-TEST-REAL-AGENT: ${file} arrancó una CLI de agente que no es suya:\n${[...new Set(calls)].map((call) => `  ${call}`).join("\n")}\n`);
  process.exitCode = 1;
});
