import { spawn } from "node:child_process";
import { connect } from "node:net";
import { t } from "#core/texts";

/**
 * Corre dentro del encierro, en el sitio de `git` y `gh` (CH2, 1.7.5): pide por la
 * puerta la orden que necesita la cuenta de GitHub y devuelve su resultado como si
 * fuera ella. No decide nada: juzga la puerta y permite el propietario.
 */
const [program, ...args] = process.argv.slice(2);
const GIT = "/run/nilo/real/git";

const run = (words, { quiet = false } = {}) => new Promise((resolve) => {
  const child = spawn(GIT, words, { stdio: ["inherit", quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes" } });
  const out = { stdout: "", stderr: "" };
  if (quiet) for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (chunk) => { out[name] += chunk; });
  child.once("error", (error) => resolve({ code: 127, ...out, stderr: `${error.message}\n` }));
  child.once("close", (code) => resolve({ code: code ?? 1, ...out }));
});

const ask = (words) => new Promise((resolve) => {
  const socket = connect("/run/nilo/door/gate.sock");
  let text = "";
  const lost = { code: 1, stdout: "", stderr: t("Nilo no contestó a la petición de permiso.\n") };
  socket.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
  socket.on("error", () => resolve(lost));
  socket.on("end", () => { try { resolve(JSON.parse(text)); } catch { resolve(lost); } });
  socket.write(`${JSON.stringify({ program, args: words, cwd: process.cwd() })}\n`);
});

const finish = ({ code, stdout, stderr }) => { process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = code; return code; };

/** Un remoto local o público no necesita la cuenta: git decide, y sólo si le falta la sesión se pide. */
async function reach(words) {
  const alone = await run(words, { quiet: true });
  const needsAccount = alone.code !== 0 && /could not read (?:username|password)|authentication failed|repository not found|permission denied|host key verification|cannot run ssh|ssh: (?:command )?not found|terminal prompts disabled/i.test(alone.stderr);
  return finish(needsAccount ? await ask(words) : alone);
}

const at = args.findIndex((word) => word === "pull");
if (program !== "git") await ask(args).then(finish);
else if (at < 0) await reach(args);
else {
  // `pull` es traer y juntar. Sólo traer necesita la cuenta; juntar corre aquí, con los hooks y filtros del proyecto sin ella.
  const before = args.slice(0, at);
  const joins = /^(?:-r|--(?:no-)?rebase(?:=.*)?|--ff|--no-ff|--ff-only|--(?:no-)?squash|--(?:no-)?commit|--(?:no-)?autostash|--no-edit|--(?:no-)?stat)$/;
  const flags = args.slice(at + 1).filter((word) => joins.test(word));
  if (await reach([...before, "fetch", ...args.slice(at + 1).filter((word) => !joins.test(word))]) === 0) {
    const setting = async (...names) => { for (const name of names) { const { code, stdout } = await run([...before, "config", "--get", name], { quiet: true }); if (code === 0) return stdout.trim(); } return null; };
    const branch = (await run([...before, "symbolic-ref", "--short", "-q", "HEAD"], { quiet: true })).stdout.trim();
    const asked = flags.findLast((word) => /^(?:-r|--(?:no-)?rebase)/.test(word));
    const rebase = asked ? !/^--no-rebase|=false$/.test(asked) : ![null, "false"].includes(await setting(`branch.${branch}.rebase`, "pull.rebase"));
    const rest = flags.filter((word) => !/rebase|^-r$/.test(word));
    // Sin decir cómo juntar dos historias distintas, git no elige: aquí tampoco.
    const chosen = rest.some((word) => /ff|squash|commit/.test(word)) || asked || await setting("pull.ff") === "false" ? [] : ["--ff-only"];
    process.exitCode = (await run(rebase ? [...before, "rebase", ...rest.filter((word) => /autostash|stat/.test(word)), "FETCH_HEAD"] : [...before, "merge", ...chosen, ...rest, "FETCH_HEAD"])).code;
  }
}
