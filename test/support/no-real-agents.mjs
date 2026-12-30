import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { Socket } from "node:net";
import { tmpdir } from "node:os";

/**
 * Ninguna prueba puede gastar una cuenta de verdad (PB1, 1.7.4). Se carga antes de cada fichero de prueba
 * (`node --import ./test/support/no-real-agents.mjs --test …`) y pone delante en el PATH unas CLI de agente que salen
 * con error y dejan escrito quién las llamó; si hay algo escrito al terminar, el fichero falla. La CLI falsa que pide
 * una prueba (`fake-cli.mjs`) va delante de éstas. `node --test` a secas se salta la barrera.
 *
 * Tampoco sale a la red (CH4, 1.7.5): un canal de chat probado contra su servidor de verdad le escribiría a alguien.
 * Sólo se llega a esta máquina, que es donde están los servidores falsos.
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

// El recorrido con el Codex de verdad (CD2, 1.8.6) lo arranca por su ruta, con un modelo falso en esta máquina y su propia carpeta: no usa ninguna cuenta.
// El de Claude (HK1, 1.8.6), igual: el servidor falso es el suyo y su carpeta, de la prueba.
for (const name of AGENTS) {
  process.env[`NILO_TEST_REAL_${name.toUpperCase()}`] ??= (process.env.PATH ?? "").split(delimiter).filter(Boolean)
    .flatMap((path) => (windows ? [`${name}.exe`, `${name}.cmd`] : [name]).map((file) => join(path, file))).find((path) => existsSync(path)) ?? "";
}
// Sin shell, Windows sólo busca `.exe` y no vería los de arriba: las carpetas que traen uno real salen del PATH.
const real = (path) => windows && AGENTS.some((name) => existsSync(join(path, `${name}.exe`)));
process.env.PATH = [directory, ...(process.env.PATH ?? "").split(delimiter).filter((path) => path && !real(path))].join(delimiter);

const LOCAL = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127\.0\.0\.1|0\.0\.0\.0|::)$/i;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function guarded(...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const target = first !== null && typeof first === "object" ? first : typeof first === "number" || /^\d+$/.test(String(first)) ? { host: typeof second === "string" ? second : undefined } : { path: first };
  if (!target.path && !LOCAL.test(target.host ?? "localhost")) throw new Error(`NILO-TEST-NETWORK: ${file} intenta salir a la red (${target.host}): usa un servidor falso en 127.0.0.1`);
  return connect.apply(this, args);
};

// Lo que Nilo sabe de las cuentas y de la máquina vive en NILO_HOME: una prueba que no pone la suya escribía en la del propietario.
process.env.NILO_HOME = join(directory, "home");
// Y una máquina sin memoria en ese momento cambiaría lo que Nilo decide: la prueba que lo mira pone la suya (RC2, 1.8.0).
process.env.NILO_FREE_MEMORY_MB ??= "65536";
// En Windows un turno de chat entraría en el WSL del propietario (CH6, 1.8.0): la prueba que lo mira pone el suyo.
process.env.NILO_CHAT_WSL = "off";
// Mirar con qué cuenta entra una terminal abre la del propietario, y prepararla cambia su perfil (AC1, 1.8.1): la prueba que lo mira pone la suya.
process.env.NILO_TERMINALS = "off";
// Preguntarle a Codex por los hooks arranca el del propietario (CD1, 1.8.6): la prueba que lo mira pone el suyo.
process.env.NILO_ASK_CODEX = "off";
// Las pruebas del hook de contexto lo corren sin el que abre la sesión, y no hay a quién esperar (HK1, 1.8.6).
process.env.NILO_SESSION_WAIT_MS = "0";

// Las pruebas comparan los textos tal como están escritos, en español; la que mira otro idioma pone el suyo (EN1, 1.8.0).
process.env.NILO_LANG = "es";
process.env.NILO_AGENT_LANG = "es";

process.on("exit", () => {
  let calls;
  try { calls = readFileSync(log, "utf8").trim().split(/\r?\n/); } catch { return; }
  process.stderr.write(`NILO-TEST-REAL-AGENT: ${file} arrancó una CLI de agente que no es suya:\n${[...new Set(calls)].map((call) => `  ${call}`).join("\n")}\n`);
  process.exitCode = 1;
});
