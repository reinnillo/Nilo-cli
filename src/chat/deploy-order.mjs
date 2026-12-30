import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { WINDOWS_BUSY, sha256 } from "#core/json";
import { porcelainEntries } from "#core/git";
import { installationRepositories, scmFor } from "#core/scm";
import { either, t } from "#core/texts";
import { credentialPath } from "#core/untrusted-text";
import { deployEnvironment, deployReady, planText, publish } from "#execution/deploy";
import { chatPaths } from "#chat/conversation";
import { execute, noAnswer, orderEnvironment, quoted } from "#chat/gate";
import { FILE_CHARS, runOnHost, saidOutput } from "#chat/host-order";
import { readChatProject, updateChatProject } from "#chat/projects";
import { maskSecrets } from "#chat/secrets";

/**
 * `nilo deploy` pedido desde el chat (DC1, 1.8.0): el propietario ve qué commit sale,
 * qué cambió desde el anterior y las órdenes que lo publican, y con su «sí» se publica
 * ese commit, no la carpeta, donde el agente sigue escribiendo.
 *
 * El commit se trae a un repositorio de Nilo, fuera del alcance del agente
 * (`NILO_HOME/chat/deploy/<proyecto>/`), y sale de una copia de ahí. Lo que se publicó
 * la última vez lo recuerda `#chat/projects` por la misma razón: con eso se compara.
 */
const COMMITS_SHOWN = 10;
const FILES_SHOWN = 8;
const CHECK_MS = 60_000;
const ASKED = "refs/nilo/asked";
/** Lo que decide cómo se publica, aunque la orden no lo nombre. */
const DEPLOYS = /(?:^|\/)(?:(?:[\w.-]*\.)?Dockerfile(?:\.[\w.-]+)?|\.dockerignore|(?:docker-)?compose[\w.-]*\.ya?ml)$/i;
/** Un programa que lee sus pasos de un fichero que no se nombra. */
const READS = [[/\b(?:npm|pnpm|yarn|bun)\b/, "package.json"], [/\bmake\b/, "Makefile"], [/\bjust\b/, "justfile"]];

const refuse = (text) => ({ refuse: text });
const folderOf = (root, env) => join(chatPaths(env).home, "deploy", sha256(root).slice(0, 16));
const plain = (text) => text.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, " ").replaceAll("`", "'").replace(/ {2,}/g, " ").trim().slice(0, 100);
const list = (names, most = 5) => `${names.slice(0, most).map((name) => `\`${plain(name)}\``).join(", ")}${names.length > most ? t` y ${names.length - most} más` : ""}`;

/** git en el repositorio de Nilo: con la configuración del propietario, nunca con la del proyecto. */
async function ours(store, args, env) {
  const { code, stdout, stderr } = await execute({ command: "git", args: ["-c", "gc.auto=0", "-c", "core.hooksPath=/dev/null", `--git-dir=${store}`] }, args, { cwd: dirname(store), env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file" } });
  if (code !== 0) throw new Error(`git ${args[0]}: ${stderr.trim().split("\n").at(-1)}`);
  return stdout;
}

/** Trae el commit actual del proyecto. Su git corre en el encierro: su configuración la escribe el agente. */
async function bringCommit(root, { store, wall, env }) {
  await mkdir(dirname(store), { recursive: true, mode: 0o700 });
  if (!await lstat(store).catch(() => null)) await execute({ command: "git", args: ["init", "-q", "--bare", store] }, [], { cwd: dirname(store), env });
  const { command, args } = wall.order(root);
  await ours(store, ["fetch", "-q", "--no-tags", `--upload-pack=${[command, ...args, "git", "upload-pack"].map(quoted).join(" ")}`, root, `+HEAD:${ASKED}`], env);
  return (await ours(store, ["rev-parse", ASKED], env)).trim();
}

/** Un fichero que git no guarda, sin seguir ningún enlace para llegar a él. */
async function carried(root, name) {
  const path = join(await realpath(root), name);
  const at = await realpath(path).catch(() => null);
  if (!at) return refuse(t`Este proyecto dice que para publicarse necesita \`${name}\`, y no está.`);
  if (at !== path || !(await lstat(path)).isFile()) return refuse(t`\`${name}\` es un enlace o no es un fichero, y no se publica con él.`);
  const bytes = await readFile(path);
  return { name, bytes, sha256: sha256(bytes) };
}

/** Los ficheros que deciden cómo se publica y cambiaron desde `before`: su diferencia, o enteros la primera vez. */
async function deployFiles({ store, commit, before, plan, env }) {
  const text = [plan.command, plan.verify, plan.rollback].filter(Boolean).join("\n");
  const named = new Set(text.split(/[\s'"`;&|<>(){}$=]+/).map((word) => word.replace(/^\.\//, "")));
  const reads = new Set(READS.filter(([program]) => program.test(text)).map(([, name]) => name));
  const kept = (names) => names.split("\0").filter((name) => name && (named.has(name) || DEPLOYS.test(name) || reads.has(basename(name)) || [...named].some((word) => word.includes(".") && word === basename(name))));
  const paths = kept(await ours(store, before ? ["diff", "--name-only", "--no-renames", "-z", before, commit] : ["ls-tree", "-r", "-z", "--name-only", commit], env));
  const files = [];
  const hidden = [];
  for (const [index, path] of paths.entries()) {
    // Una diferencia enseña también lo de antes: aquí basta el nombre para no enseñarlo.
    const content = credentialPath(path) || /[^\p{L}\p{N}\p{P}\p{S} ]|`/u.test(path) ? null : await ours(store, before ? ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", before, commit, "--", `:(literal)${path}`] : ["show", "--no-textconv", `${commit}:${path}`], env);
    if (index >= FILES_SHOWN || content === null || content.length > FILE_CHARS || content.includes("\0")) hidden.push(path);
    else files.push({ name: path, text: content.replace(/\r\n/g, "\n").trimEnd() });
  }
  return { files, hidden };
}

/** Lo que no está guardado en git y por eso no sale. */
async function unsaved(root, { wall, env }) {
  const { code, stdout } = await execute(wall.order(root), ["git", "status", "--porcelain=v1", "-z"], { cwd: root, env: orderEnvironment(env, null) });
  return code === 0 ? porcelainEntries(stdout).entries.map(({ path }) => path).filter((path) => !path.startsWith(".Nilo/")) : [];
}

/** Monta el commit y lo que git no guarda, en una carpeta que se llama como la del proyecto: hay programas que toman de ahí su nombre. */
async function copyOf(root, { store, commit, files, env }) {
  const copy = join(dirname(store), "copias", `${commit.slice(0, 12)}-${randomBytes(3).toString("hex")}`, basename(root));
  await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
  await ours(store, ["worktree", "add", "-q", "--detach", "--force", copy, commit], env);
  for (const { name, bytes } of files) {
    const target = join(copy, name);
    await mkdir(dirname(target), { recursive: true });
    // Una carpeta que en el commit es un enlace lo dejaría en otro sitio.
    if (await realpath(dirname(target)) !== join(await realpath(copy), dirname(name))) throw new Error(t`la carpeta de ${name} es un enlace`);
    await rm(target, { force: true });
    await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
  }
  return copy;
}

/** Quita las copias que ya no sirven: queda la publicada, que puede estar usándose, y la de antes. */
async function prune(store, keep, env) {
  const copies = join(dirname(store), "copias");
  for (const name of await readdir(copies)) {
    // Lo que un contenedor dejó dentro puede ser de otro usuario: se queda.
    if (!keep.includes(name)) await rm(join(copies, name), { recursive: true, force: true }).catch((error) => { if (!WINDOWS_BUSY.has(error.code)) throw error; });
  }
  await ours(store, ["worktree", "prune"], env);
}

/** Ver `KINDS` en `#chat/approvals`. */
export const deployOrder = Object.freeze({
  programs: ["nilo"],

  async prepare(asked, { root, env, wall }) {
    if (asked.args.length !== 1 || asked.args[0] !== "deploy") return refuse(t("De Nilo, por aquí sólo se pide `nilo deploy`."));
    if (scmFor(root).name !== "git") return refuse(t("Este proyecto no está en git, así que no hay una versión exacta que enseñarle al propietario. Desde el chat no se publica."));
    if (installationRepositories(root).length > 1) return refuse(t("Este proyecto reparte su código en varios repositorios, y desde el chat sólo se publica uno. Lo hace el propietario en ese equipo, con `nilo deploy`."));
    let ready;
    try { ready = await deployReady(root, { env }); } catch (error) { return refuse(error.message); }
    const { plan, pending } = ready;
    const store = join(folderOf(root, env), "repo.git");
    let commit;
    try { commit = await bringCommit(root, { store, wall, env }); } catch (error) { return refuse(t`No pude leer la versión que saldría: ${error.message}`); }
    if ((await ours(store, ["ls-tree", "--name-only", commit, ".gitmodules"], env)).trim()) return refuse(t("Este proyecto usa submódulos de git, y desde el chat saldría sin ellos. Lo publica el propietario en ese equipo, con `nilo deploy`."));
    for (const { block, commits } of pending) for (const approved of commits) {
      const inside = await ours(store, ["merge-base", "--is-ancestor", approved, commit], env).then(() => true, () => false);
      if (!inside) return refuse(t`Lo aprobado de ${block} no está en la versión que saldría (${commit.slice(0, 8)}). ¿Está el proyecto en otra rama?`);
    }
    const files = [];
    for (const name of plan.files) {
      const file = await carried(root, name);
      if (file.refuse) return file;
      files.push(file);
    }
    const { published = null } = await readChatProject(root, env);
    const before = published && await ours(store, ["cat-file", "-e", `${published.commit}^{commit}`], env).then(() => published.commit, () => null);
    const subjects = (await ours(store, ["log", "--no-show-signature", "--format=%s", "-z", ...(before ? [`${before}..${commit}`] : ["-1", commit])], env)).split("\0").filter(Boolean).map(plain);
    const changed = await deployFiles({ store, commit, before, plan, env });
    const loose = await unsaved(root, { wall, env });
    return { title: t("PUBLICAR TU PROYECTO"), command: planText(plan), files: changed.files,
      order: { commit, plan: planText(plan), blocks: pending.map(({ block }) => block), files: files.map(({ name, sha256: digest }) => ({ name, sha256: digest })) },
      details: [
        before === commit ? t`Sale otra vez la versión ${commit.slice(0, 8)}, la misma de la última vez.`
          : before ? [t`Sale la versión ${commit.slice(0, 8)}. Cambios desde la última vez (${subjects.length}):`, ...subjects.slice(0, COMMITS_SHOWN).map((subject) => `- ${subject}`), ...(subjects.length > COMMITS_SHOWN ? [t`- y ${subjects.length - COMMITS_SHOWN} más`] : [])].join("\n")
            : t`Sale la versión ${commit.slice(0, 8)}: ${subjects[0] ?? t("sin título")}. Es la primera que se publica desde el chat: no sé qué hay publicado ahora.`,
        t`Aprobado por el revisor: ${list(pending.map(({ block }) => block))}.`,
        ...(loose.length ? [t`Sin guardar en git, y no sale: ${list(loose)}.`] : []),
        ...(files.length ? [t`Lleva también, sin guardar en git: ${list(files.map(({ name }) => name), 20)}.`] : []),
        ...(changed.hidden.length ? [t`Cambia cómo se publica y no te lo enseño (es largo, son demasiados o guarda claves): ${list(changed.hidden, 20)}.`] : []),
        ...(before && !changed.files.length && !changed.hidden.length ? [t("Cómo se publica no cambió desde la última vez.")] : []),
        ...(plan.verify ? [] : [t("Nadie comprobará que responde: este proyecto no dice cómo.")]),
        plan.rollback ? t("Si falla, vuelve a lo anterior; lo que haya cambiado en una base de datos no se deshace.") : t("Si falla, se queda como quede: este proyecto no dice cómo volver atrás."),
        t("Corre en tu equipo, fuera del encierro y con todos tus permisos.")] };
  },

  // Una publicación empezada no se corta: termina, o vuelve atrás. Por eso no mira `signal`.
  async run(order, { root, env, id, answerMs }) {
    let ready;
    try { ready = await deployReady(root, { env }); } catch (error) { return noAnswer(error.message); }
    const pending = ready.pending.filter(({ block }) => order.blocks.includes(block));
    if (planText(ready.plan) !== order.plan) return noAnswer(t("La forma de publicar cambió después de pedir el permiso. Pídelo otra vez."));
    if (pending.length !== order.blocks.length) return noAnswer(t("Lo que esperaba publicarse cambió después de pedir el permiso. Pídelo otra vez."));
    const files = [];
    for (const { name, sha256: digest } of order.files) {
      const file = await carried(root, name);
      if (file.sha256 !== digest) return noAnswer(t`${name} cambió después de pedir el permiso. Pídelo otra vez.`);
      files.push(file);
    }
    const store = join(folderOf(root, env), "repo.git");
    const copy = await copyOf(root, { store, commit: order.commit, files, env });
    const environment = deployEnvironment({}, root, order.commit);
    const run = async (command, { checks }) => {
      const { code, output, ending } = await runOnHost(["bash", "-c", command], { cwd: copy, env, id, extra: environment, ...(checks ? { timeoutMs: CHECK_MS } : {}) });
      return { exit_code: code, output: `${output}${ending}` };
    };
    const result = await publish(root, { plan: ready.plan, pending }, { run, head: order.commit, answerMs });
    if (result.passed) {
      const at = basename(dirname(copy));
      const { published } = await updateChatProject(root, (project) => { project.published = { commit: order.commit, at: result.at, copy: at, previous: project.published?.copy ?? null }; }, env);
      await prune(store, [published.copy, published.previous], env);
    }
    const { rollback, verify } = ready.plan;
    const how = result.passed ? t`Publicada la versión ${order.commit.slice(0, 8)}${either(verify, ", y responde", "")}.`
      : [t`No se publicó la versión ${order.commit.slice(0, 8)}: ${result.reason || t("falló sin decir por qué")}.`,
        !rollback ? t("Este proyecto no dice cómo volver atrás: mira cómo quedó.") : !result.rolled_back ? t("Tampoco se pudo volver a lo anterior.") : result.restored === null ? t("Volví a lo anterior, sin comprobar si responde.") : result.restored ? t("Volví a lo anterior, y responde.") : t("Volví a lo anterior, pero NO responde.")].join(" ");
    return { code: result.passed ? 0 : 1, how: await maskSecrets(root, how), stdout: `${await maskSecrets(root, `${how}\n${result.output}`)}\n`, stderr: "" };
  },

  report: ({ code, how, stdout, stderr }) => [how ?? t("No se publicó nada."), ...(code === 0 ? [] : [saidOutput(how ? stdout.slice(how.length) : stderr)])].filter(Boolean).join("\n"),
});
