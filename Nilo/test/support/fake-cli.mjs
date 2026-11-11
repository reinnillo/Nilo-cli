import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * CLIs falsas de otros proveedores para probar los agentes externos sin gastar
 * la cuenta de nadie. Cada una es un shim con el nombre de la CLI (`codex.cmd` en
 * Windows, como las de npm; un script `sh` en POSIX) que llama a un programa de
 * Node. Con `--version` imprime su versión; si no, deja en `FAKE_CLI_LOG/<cli>.json`
 * sus argumentos, cwd, stdin y la variable de entorno del run, escribe su último
 * mensaje en `-o` si se lo pasan, y obedece `FAKE_CLI_EXIT`, `FAKE_CLI_SLEEP_MS`
 * y `FAKE_CLI_WRITE` (un fichero que crea en su cwd). `sandbox -- …` es la
 * comprobación del aislamiento: sale con `FAKE_CLI_SANDBOX_EXIT` (0 por defecto)
 * y, si falla, con el error de bubblewrap de #97.
 */
const PROGRAM = String.raw`
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [name, ...args] = process.argv.slice(2);
if (args[0] === "sandbox") {
  const code = Number(process.env.FAKE_CLI_SANDBOX_EXIT ?? 0);
  if (code) console.error("bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted");
  else console.log("v99.0.0");
  process.exit(code);
}
if (args.includes("--version")) { console.log(name + "-fake 9.9.9"); process.exit(0); }
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", async () => {
  const log = process.env.FAKE_CLI_LOG;
  if (log) { mkdirSync(log, { recursive: true }); writeFileSync(join(log, name + ".json"), JSON.stringify({ args, cwd: process.cwd(), stdin, run: process.env.NILO_EXTERNAL_RUN ?? null })); }
  const sleep = Number(process.env.FAKE_CLI_SLEEP_MS ?? 0);
  if (sleep) await new Promise((done) => setTimeout(done, sleep));
  if (process.env.FAKE_CLI_WRITE) writeFileSync(resolve(process.env.FAKE_CLI_WRITE), "producido por " + name);
  const output = args.indexOf("-o");
  if (output >= 0) writeFileSync(resolve(args[output + 1]), "mensaje final de " + name);
  console.log("salida de " + name);
  console.error("progreso de " + name);
  process.exit(Number(process.env.FAKE_CLI_EXIT ?? 0));
});
`;

/** Un directorio con las CLIs falsas `names` y un entorno cuyo PATH sólo las encuentra a ellas (y lo que el sistema necesita). */
export async function fakeClis(directory, names) {
  const bin = join(directory, "bin");
  await mkdir(bin, { recursive: true });
  const program = join(directory, "fake-cli.mjs");
  await writeFile(program, PROGRAM, "utf8");
  const windows = process.platform === "win32";
  for (const name of names) {
    if (windows) await writeFile(join(bin, `${name}.cmd`), `@"${process.execPath}" "${program}" ${name} %*\r\n`, "utf8");
    else {
      await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${program}" ${name} "$@"\n`, "utf8");
      await chmod(join(bin, name), 0o755);
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const system = windows ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  env.PATH = [bin, ...system].join(windows ? ";" : ":");
  env.FAKE_CLI_LOG = join(directory, "log");
  return { bin, env, log: (name) => join(directory, "log", `${name}.json`), dirname: dirname(program) };
}
