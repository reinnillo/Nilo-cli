import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { sha256 } from "#core/json";
import { runOwned } from "#core/owned-command";
import { DETACHED_UNIT_ENV, userManagerAvailable } from "#agents/external-agents";
import { ACCOUNT_CREDENTIALS, CHAT_ENV } from "#autonomy/machine";
import { chatPaths } from "#chat/conversation";
import { insideProject, noAnswer, shown } from "#chat/gate";
import { codeBlock } from "#chat/readable";
import { maskSecrets } from "#chat/secrets";
import { t } from "#core/texts";
import { credentialFile } from "#core/untrusted-text";

/**
 * Una orden que sale del encierro (OF1, 1.8.0): `ejecutar 'ORDEN'`. Corre en el equipo
 * del propietario, con todos sus permisos, porque la leyó entera y dijo que sí.
 *
 * También ve el contenido de los ficheros del proyecto que nombra, que los escribe el
 * agente: quedan fijados, y corre con las copias de lo que se enseñó. Lo que ellos
 * llamen a su vez no se ve, y se dice.
 */
const ORDER_MS = 10 * 60_000;
/** Lo más largo que se le enseña de un fichero. */
export const FILE_CHARS = 12_000;
const FILES_MAX = 8;
const SHOWN_CHARS = 3_000;

const refuse = (text) => ({ refuse: text });
const AT_START = String.raw`(?:^|[\n;&|(\`{]|\b(?:then|do|else|exec|env|command|nohup|time|xargs)\s)\s*(?:\w+=\S*\s+)*`;
const ROOT = new RegExp(`${AT_START}(?:\\S*/)?(?:sudo|doas|pkexec|su)(?:\\s|$)`);
const GITHUB = new RegExp(`${AT_START}(?:(?:\\S*/)?gh\\s|(?:\\S*/)?git\\s(?:-\\S+\\s+(?:[^-\\s]\\S*\\s+)?)*(?:push|fetch|pull|ls-remote)\\b)`);

const within = (root, path) => path === root || path.startsWith(root + sep);

/** Los ficheros del proyecto que nombra una orden, vistos desde su carpeta y desde las que ella misma nombra. */
async function namedFiles(root, cwd, command) {
  const project = await realpath(root);
  const names = [...new Set(command.split(/[\s'"`;&|<>(){}$]+/).flatMap((word) => [word, ...word.split(/[=:,]/)]).filter((word) => word && word !== "." && word !== ".."))];
  const at = async (base, name) => {
    const path = isAbsolute(name) ? resolve(name) : resolve(base, name);
    return within(project, path) || within(root, path) ? { path, info: await stat(path).catch(() => null) } : null;
  };
  const folders = [cwd];
  for (const name of names) { const found = await at(cwd, name); if (found?.info?.isDirectory()) folders.push(found.path); }
  const files = new Map();
  for (const folder of folders) for (const name of names) { const found = await at(folder, name); if (found?.info?.isFile()) files.set(found.path, found.info); }
  const read = [];
  for (const [path, info] of files) {
    const real = await realpath(path);
    const name = relative(within(project, path) ? project : root, path);
    if (!within(project, real)) return refuse(t`${name} es un enlace a algo de fuera de este proyecto. Nombra el fichero de verdad.`);
    if (/[`\n\r]/.test(name)) return refuse(t("Un fichero que nombra la orden lleva en su nombre caracteres que no se pueden enseñar. Cámbiaselo."));
    const bytes = await readFile(real);
    const text = credentialFile(name.replaceAll(sep, "/"), () => bytes) ? { why: t("guarda claves") } : bytes.includes(0) ? { why: t("no es texto") } : bytes.length > FILE_CHARS ? { why: t`es largo (${bytes.toString("utf8").split("\n").length} líneas)` } : { text: bytes.toString("utf8").replace(/\r\n/g, "\n").trimEnd() };
    read.push({ name, path: real, mode: info.mode & 0o777, sha256: sha256(bytes), bytes, ...text });
  }
  return { files: read };
}

/** El entorno del propietario, sin la sesión de ninguna cuenta y con su gestor de servicios a mano. */
function hostEnvironment(env, id) {
  const accounts = Object.values(ACCOUNT_CREDENTIALS).flatMap(({ tokens, folder }) => [...tokens, folder]);
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => ![...accounts, "GH_TOKEN", "GITHUB_TOKEN", DETACHED_UNIT_ENV].includes(key)));
  const runtime = `/run/user/${process.getuid?.() ?? ""}`;
  // Con la marca del chat, Nilo sigue negando ahí lo que sólo se decide en la terminal.
  return { ...(existsSync(runtime) ? { XDG_RUNTIME_DIR: runtime } : {}), ...kept, [CHAT_ENV]: id };
}

/** Corre algo en el equipo, fuera del encierro. En su propia unidad, lo que deja en marcha no muere con el turno. */
export async function runOnHost(words, { cwd, env, id, extra = {}, timeoutMs = ORDER_MS, signal }) {
  const mark = randomBytes(4).toString("hex");
  const directory = join(chatPaths(env).home, "orders", `salida-${mark}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const environment = { ...hostEnvironment(env, id), ...extra };
    const [command, ...args] = userManagerAvailable({ env: environment }) ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=nilo-orden-${mark}`, "--", ...words] : words;
    const result = await runOwned({ command, args, cwd, env: environment, timeoutMs, keep: true, logFile: join(directory, "salida"), signal });
    const ending = result.aborted ? t("\nEl propietario la paró.\n") : result.timedOut ? t("\nTardó demasiado y se paró.\n") : result.error ? `${result.error}\n` : "";
    return { code: result.code ?? 1, output: stripVTControlCharacters(result.output), ending };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Una salida como la lee el propietario: su final, en un bloque. */
export function saidOutput(text) {
  const output = text.trim();
  return output && codeBlock(output.length > SHOWN_CHARS ? `…\n${output.slice(-SHOWN_CHARS)}` : output);
}

/** Ver `KINDS` en `#chat/approvals`. */
export const hostOrder = Object.freeze({
  programs: ["ejecutar"],

  async prepare(asked, { root }) {
    const command = (asked.args.length === 1 ? asked.args[0] : shown({ program: asked.args[0], args: asked.args.slice(1) })).trim();
    if (!command) return refuse(t("Di qué orden: `ejecutar 'ORDEN'`."));
    if (ROOT.test(command)) return refuse(t("Una orden de administrador pide una contraseña, y aquí no hay teclado para escribirla. Dile al propietario qué hace falta para que lo haga él en ese equipo."));
    if (GITHUB.test(command)) return refuse(t("Lo de GitHub tiene su propio permiso: lanza `git` o `gh` directamente, sin `ejecutar`."));
    const cwd = await insideProject(root, asked.cwd);
    if (!cwd) return refuse(t("Esa carpeta no es de este proyecto."));
    const named = await namedFiles(root, cwd, command);
    if (named.refuse) return named;
    if (named.files.length > FILES_MAX) return refuse(t`Esa orden nombra ${named.files.length} ficheros del proyecto, y el propietario tendría que leerlos todos. Pide menos cosas a la vez.`);
    const hidden = named.files.filter((file) => file.why);
    return { title: t("EJECUTAR EN TU EQUIPO"), command, order: { command, cwd, files: named.files.map(({ name, path, sha256: digest, mode }) => ({ name, path, sha256: digest, mode })) },
      files: named.files.filter((file) => file.text !== undefined).map(({ name, text }) => ({ name, text })),
      details: [t`En la carpeta \`${cwd}\`, fuera del encierro y con todos tus permisos.`,
        ...hidden.map(({ name, why }) => t`No te enseño \`${name}\`: ${why}.`),
        ...(named.files.length ? [t("Lo que esos ficheros llamen a su vez no lo ves aquí.")] : [])] };
  },

  async run(order, { root, env, id, signal }) {
    if (!existsSync(order.cwd) || await insideProject(root, order.cwd) !== order.cwd) return noAnswer(t("La carpeta cambió después de pedir el permiso. Pídelo otra vez."));
    const directory = join(chatPaths(env).home, "orders", randomBytes(4).toString("hex"));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const mounts = [];
      for (const [index, file] of order.files.entries()) {
        const bytes = await readFile(file.path).catch(() => null);
        if (!bytes || sha256(bytes) !== file.sha256) return noAnswer(t`${file.name} cambió después de pedir el permiso. Pídelo otra vez.`);
        const copy = join(directory, String(index));
        await writeFile(copy, bytes, { mode: file.mode });
        mounts.push("--ro-bind", copy, file.path);
      }
      // Entre comprobar un fichero y usarlo aún podría cambiar: la orden ve en su sitio la copia comprobada.
      const words = [...(mounts.length ? ["bwrap", "--dev-bind", "/", "/", ...mounts, "--chdir", order.cwd, "--"] : []), "bash", "-c", order.command];
      const { code, output, ending } = await runOnHost(words, { cwd: order.cwd, env, id, signal });
      return { code, stdout: await maskSecrets(root, output), stderr: ending };
    } finally { await rm(directory, { recursive: true, force: true }); }
  },

  /** El resultado, tal como lo lee el propietario. */
  report: ({ code, stdout, stderr }) => [code === 0 ? t("Hecho.") : t`No salió bien (código ${code}).`, saidOutput(`${stdout}${stderr}`)].filter(Boolean).join("\n"),
});
