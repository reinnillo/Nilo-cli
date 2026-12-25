import { basename } from "node:path";
import { EXTERNAL_ENV } from "#agents/roles";
import { either, p, t } from "#core/texts";
import { agentProcesses, closeAgents, showAgent } from "#execution/agent-processes";
import { closeLostAgents } from "#core/lost-agents";
import { abandonedWork, closeFound, sweepAbandoned } from "#core/owned-command";
import { readOwners } from "#core/process-owners";
import { RUN_MARK, processDetail, userProcesses } from "#core/process-table";
import { systemRun } from "#core/system";
import { commandKind } from "#execution/command-kind";
import { SESSION_ENV } from "#work/planning-authority";

/**
 * Lo que un agente dejó en marcha (RC3, 1.8.0): `nilo processes:list` y
 * `processes:clean`.
 *
 * Lo que un agente lanza por su terminal hereda la sesión (`NILO_SESSION_ID`) o el
 * run externo que lo lanzó. Esa marca prueba de quién es, no que se pueda cerrar:
 * un servicio de verdad que arrancó un agente también la lleva. Por eso sólo se
 * cierra solo lo que, además de ser de una sesión terminada, es una prueba, una
 * compilación o un navegador sin ventana y no escucha ningún puerto. Lo demás se
 * enseña con lo que ocupa y con la orden que lo cierra.
 *
 * No entra lo que ya tiene dueño: lo que corre Nilo (`RUN_MARK`, `#core/owned-command`)
 * ni Nilo mismo. Los agentes abiertos en el equipo salen aparte (`agents`, AG1). De un contenedor sólo es propio el que lleva la etiqueta `nilo.test`;
 * los demás se cuentan y no se tocan, y nunca se borra un volumen.
 */

export const CONTAINER_LABEL = "nilo.test";
const DOCKER_MS = 10_000;
const HOST_EXIT_MS = 10_000;
/** Los que sólo lanzan a otro: cuentan por lo que lanzaron. */
const LAUNCHERS = new Set(["sh", "bash", "dash", "zsh", "ash", "env", "timeout", "nice", "time", "xvfb-run", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "uv", "uvx", "poetry"]);
const BROWSERS = /^(chrome|chromium|chromium-browser|google-chrome|chrome-headless-shell|headless_shell|firefox|msedge|MiniBrowser)$/;

/**
 * El programa que corre de verdad: `node /p/node_modules/vitest/vitest.mjs run` es
 * `vitest run`, y un proceso que se cambió el título lo lleva entero en su primer argumento.
 */
export function runningCommand(argv) {
  const words = argv.length === 1 ? argv[0].split(/[\s():]+/).filter(Boolean) : argv;
  if (!/^(node|nodejs|bun|deno)$/.test(basename(words[0] ?? ""))) return words;
  const at = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
  if (at < 0 || words.slice(1, at).includes("--test")) return words;
  const installed = /node_modules\/(?:\.bin\/|(?:@[^/]+\/)?)([^/]+)(?:\/.*?([^/]+))?$/.exec(words[at]);
  if (!installed) return /^[a-z][\w-]*$/.test(words[at]) && argv.length === 1 ? words.slice(at) : words;
  const [, name, file] = installed;
  const script = file?.replace(/\.[cm]?js$/, "");
  // `typescript/bin/tsc` se llama como su fichero; `@playwright/test/cli.js`, como su paquete.
  const program = /\/bin\//.test(words[at]) && script ? script : words[at].includes("/@playwright/") ? "playwright" : name;
  return [program, ...words.slice(at + 1)];
}

/** Si un proceso es una prueba, una compilación o un navegador sin ventana. Un servidor de desarrollo comparte programa con la compilación. */
async function disposableProgram({ argv }, cwd) {
  const words = runningCommand(argv);
  if (BROWSERS.test(basename(words[0] ?? ""))) return argv.some((word) => /^--(headless|type=)/.test(word) || word === "-headless");
  const kind = await commandKind(words, cwd ?? "/");
  if (kind === "build") return words.some((word) => /^build(?:$|[:_-])/.test(word)) || /^(webpack|rollup|tsup)$/.test(basename(words[0])) && !words.some((word) => /^(serve|--watch|-w)$/.test(word));
  return ["test", "typecheck", "lint"].includes(kind);
}

/** Un proceso cuenta como prueba si lo es él, o si sólo lanza a otros que lo son todos. */
async function disposable(entry) {
  if (await disposableProgram(entry, entry.cwd)) return true;
  if (!LAUNCHERS.has(basename(entry.argv[0] ?? "")) || !entry.children.length) return false;
  for (const child of entry.children) if (!await disposable(child)) return false;
  return true;
}

const ownerOf = (env) => env[EXTERNAL_ENV] || env[SESSION_ENV] || null;
const isNilo = (argv) => argv.slice(0, 3).some((word) => /[/\\]nilo\.mjs$|(^|\/)nilo$/.test(word)) || argv.includes("-e") && argv.some((word) => /[/\\]nilo\.mjs/.test(word));
const flatten = (entry) => [entry, ...entry.children.flatMap(flatten)];

/** Lo marcado, por familias: cada una es el proceso marcado más alto y todo lo que cuelga de él. */
function families() {
  const processes = userProcesses([SESSION_ENV, EXTERNAL_ENV, RUN_MARK]);
  if (!processes) return null;
  const byPid = new Map(processes.map((entry) => [entry.pid, { ...entry, children: [] }]));
  const mine = (entry) => Boolean(entry && ownerOf(entry.env) && !entry.env[RUN_MARK] && !isNilo(entry.argv));
  const roots = [];
  for (const entry of byPid.values()) {
    const parent = byPid.get(entry.ppid);
    if (mine(entry) && !(mine(parent) && ownerOf(parent.env) === ownerOf(entry.env))) roots.push(entry);
    else if (parent) parent.children.push(entry);
  }
  return { roots, byPid };
}

/** Si `entry` cuelga todavía del programa de su sesión: con `/clear` termina la sesión y sus tareas pueden seguir en uso. */
function underHost(entry, host, byPid) {
  for (let parent = byPid.get(entry.ppid); parent; parent = byPid.get(parent.ppid)) if (parent.pid === host?.pid) return true;
  return false;
}

/**
 * Lo que dejaron en marcha las sesiones y runs de esta máquina. `closable` es lo
 * que Nilo cierra solo; `why`, por qué lo demás no. `null` donde no se puede saber.
 */
export async function leftoverProcesses({ env = process.env } = {}) {
  const found = families();
  if (!found) return null;
  const owners = await readOwners(env);
  const list = [];
  for (const root of found.roots) {
    const owner = owners.get(ownerOf(root.env));
    const state = owner?.state ?? "unknown";
    const members = flatten(root);
    const details = members.map((entry) => Object.assign(entry, processDetail(entry.pid)));
    const ports = [...new Set(details.flatMap((entry) => entry.ports))];
    const attached = state === "ended" && owner.host_alive && underHost(root, owner.host, found.byPid);
    const why = state === "live" ? t("su sesión sigue abierta") : state === "unknown" ? t("no consta que su sesión terminara") : attached ? t("su programa sigue abierto")
      : ports.length ? t`escucha en ${ports.map((port) => `localhost:${port}`).join(", ")}: puede ser un servicio` : await disposable(root) ? null : t("Nilo no lo reconoce como una prueba");
    list.push({ pid: root.pid, identity: root.identity, command: root.argv.join(" ").slice(0, 160) || root.name, cwd: root.cwd, project: owner?.root ?? null, session: ownerOf(root.env), session_state: state,
      processes: members.length, memory_mb: details.reduce((sum, entry) => sum + entry.memory_mb, 0), age_minutes: Math.round(root.age_seconds / 60), ...(ports.length ? { ports } : {}),
      closable: why === null, ...(why ? { why } : {}), ...(why && state !== "live" ? { close: `nilo processes:clean --pid ${root.pid} --apply` } : {}) });
  }
  return list;
}

/** Los contenedores de la máquina: los de prueba (`nilo.test=<sesión>`), con el estado de su sesión, y cuántos son de otros. */
async function containers(env, run) {
  const { code, stdout, stderr } = run("docker", ["ps", "-a", "--no-trunc", "--format", `{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Label "${CONTAINER_LABEL}"}}`], { timeout: DOCKER_MS });
  if (code !== 0) return { problem: /ENOENT/.test(stderr) ? null : t`no se pudieron mirar los contenedores: ${stderr.trim().slice(0, 200) || t`docker salió con ${code}`}` };
  const owners = await readOwners(env);
  const all = stdout.split("\n").filter(Boolean).map((line) => { const [id, name, status, session] = line.split("\t"); return { id, name, status, session: session?.trim() || null }; });
  const labelled = all.filter(({ session }) => session).map((entry) => ({ ...entry, session_state: owners.get(entry.session)?.state ?? "unknown" }));
  return { own: labelled.map((entry) => ({ ...entry, closable: entry.session_state === "ended", ...(entry.session_state === "ended" ? {} : { why: entry.session_state === "live" ? t("su sesión sigue abierta") : t("no consta que su sesión terminara") }) })),
    others: all.length - labelled.length };
}

const UNREADABLE = { win32: t("Windows no deja leer de qué sesión es un proceso ajeno: aquí sólo consta lo que corrió Nilo y los contenedores con etiqueta"),
  darwin: t("en macOS no está comprobado cómo saber de qué sesión es un proceso: aquí sólo consta lo que corrió Nilo y los contenedores con etiqueta") };

/** `nilo processes:list`: lo que hay en marcha de sesiones y runs, lo que se puede cerrar y lo que no se pudo saber. */
export async function listLeftovers({ env = process.env, run = systemRun } = {}) {
  const processes = await leftoverProcesses({ env });
  const docker = await containers(env, run);
  const { commands, trees } = await abandonedWork({ env });
  const agents = await agentProcesses({ env });
  const unknown = [...(processes ? [] : [UNREADABLE[process.platform] ?? t`en ${process.platform} no está comprobado`]), ...(docker.problem ? [docker.problem] : []),
    ...(agents ? [] : [t`en ${process.platform} no está comprobado cómo encontrar los agentes abiertos`])];
  return { status: "PASS", agents: (agents ?? []).map(showAgent), processes: (processes ?? []).map(({ identity: _identity, ...entry }) => entry), containers: docker.own ?? [], other_containers: docker.others ?? 0,
    interrupted: { commands, trees }, ...(unknown.length ? { unknown } : {}),
    ...([...(processes ?? []), ...(agents ?? [])].some((entry) => entry.close) ? { note: t("Lo que Nilo no cierra solo puede ser un servicio o una sesión en uso: pregunta al propietario antes de cerrarlo con su orden.") } : {}) };
}

/** Cierra las familias de `chosen` que sigan siendo las mismas, con todo lo que cuelgue de ellas. */
async function closeFamilies(chosen) {
  const wanted = new Map(chosen.map(({ pid, identity }) => [pid, identity]));
  const members = new Map();
  await closeFound(async () => {
    // Al morir el de arriba, lo que colgaba queda suelto: se recuerda a cada uno, con quién era.
    for (const root of families().roots) if (wanted.get(root.pid) === root.identity) for (const entry of flatten(root)) members.set(entry.pid, entry);
    const alive = new Map(userProcesses([]).map((entry) => [entry.pid, entry.identity]));
    return [...members.values()].filter((entry) => alive.get(entry.pid) === entry.identity).map(({ pid, name }) => ({ pid, name }));
  });
}

/** Cierra solo las pruebas que dejaron las sesiones terminadas, o la de `owner`. Devuelve lo que cerró y lo que queda por decidir. */
export async function closeOrphanTests({ env = process.env, owner = null } = {}) {
  const found = (await leftoverProcesses({ env }) ?? []).filter((entry) => entry.session_state === "ended" && (!owner || entry.session === owner));
  const closed = found.filter((entry) => entry.closable);
  if (closed.length) await closeFamilies(closed);
  return { closed, left: found.filter((entry) => !entry.closable) };
}

/**
 * `nilo processes:clean [--pid N,N] [--session-id ID] [--apply]`: cierra las pruebas y los
 * contenedores de prueba de sesiones terminadas, y lo que dejó un Nilo que murió. Sin `--apply` sólo
 * dice qué cerraría. Con `--pid`, sólo esos de la lista: así se cierra lo que Nilo no cierra solo,
 * también un agente que él no lanzó.
 */
export async function cleanLeftovers({ apply = false, pids = null, session = null, env = process.env, run = systemRun } = {}) {
  // Al terminar una sesión, su programa aún se está cerrando, y con él lo que colgaba de él.
  for (const until = Date.now() + HOST_EXIT_MS; apply && session && Date.now() < until && (await readOwners(env)).get(session)?.host_alive;) await new Promise((resolve) => { setTimeout(resolve, 200); });
  const processes = (await leftoverProcesses({ env }) ?? []).filter((entry) => !session || entry.session === session);
  const agents = pids || !session ? await agentProcesses({ env }) ?? [] : [];
  if (pids) {
    const missing = pids.filter((pid) => ![...processes, ...agents].some((entry) => entry.pid === pid));
    if (missing.length) throw new Error(t`PROCESS-UNKNOWN: ${missing.join(", ")} no está en nilo processes:list; Nilo sólo cierra lo que sale en esa lista`);
    const busy = agents.filter((entry) => pids.includes(entry.pid) && !entry.close && !entry.closable);
    if (busy.length) throw new Error(`PROCESS-AGENT-BUSY: ${busy.map((entry) => `${entry.pid}: ${entry.why}`).join("; ")}`);
    const live = processes.filter((entry) => pids.includes(entry.pid) && entry.session_state === "live");
    if (live.length) throw new Error(t`PROCESS-SESSION-LIVE: ${live.map((entry) => `${entry.pid} (${entry.command})`).join(", ")}: su sesión sigue abierta y puede estar usándolo; ciérralo desde ella`);
  }
  const chosen = processes.filter((entry) => (pids ? pids.includes(entry.pid) : entry.closable));
  const quitting = agents.filter((entry) => (pids ? pids.includes(entry.pid) : entry.closable));
  const docker = pids ? {} : await containers(env, run);
  const boxes = (docker.own ?? []).filter((entry) => entry.closable && (!session || entry.session === session));
  const show = ({ identity: _identity, closable: _closable, why: _why, close: _close, ...entry }) => entry;
  const result = { agents: quitting.map(showAgent), processes: chosen.map(show), containers: boxes.map(({ name, status }) => ({ name, status })) };
  if (!apply) return { status: "DRY_RUN", ...result, note: t("No se cerró nada: repite con --apply") };
  if (!pids && quitting.length) await closeLostAgents({ env });
  if (pids && quitting.length) await closeAgents(quitting);
  if (chosen.length) await closeFamilies(chosen);
  const problems = docker.problem ? [docker.problem] : [];
  for (const box of boxes) {
    // Sin `-v`: un volumen puede tener datos y no se borra nunca.
    const { code, stderr } = run("docker", ["rm", "-f", box.id], { timeout: DOCKER_MS });
    if (code !== 0) problems.push(`${box.name}: ${String(stderr).trim().slice(0, 200)}`);
  }
  const interrupted = pids || session ? null : await sweepAbandoned();
  return { status: problems.length ? "PARTIAL" : "APPLIED", ...result, ...(interrupted ? { interrupted } : {}), ...(problems.length ? { problems } : {}) };
}

const SHOWN = 3;
const describe = (entry) => t`${entry.command.slice(0, 80)} (pid ${entry.pid}, ${entry.memory_mb} MB, desde hace ${entry.age_minutes} min; ${entry.why})`;

/** Lo que se dice al abrir una sesión: lo que se acaba de cerrar de otra ya terminada y lo que espera una decisión. `null` si no hay nada. */
export async function leftoversNotice({ env = process.env } = {}) {
  const agents = (await closeLostAgents({ env })).filter(({ outcome }) => outcome === "closed");
  const lost = agents.length ? t`Nilo cerró ${agents.length} ${either(agents.length === 1, "agente que había perdido", "agentes que habían perdido")} a quien lo lanzó y seguía gastando memoria: ${agents.slice(0, SHOWN).map(({ provider, run }) => `${provider} (${run})`).join(", ")}.` : null;
  const { closed, left } = await closeOrphanTests({ env });
  if (!closed.length && !left.length) return lost;
  return t(p`${lost ? `${lost} ` : ""}Nilo encontró procesos de sesiones que ya terminaron.${closed.length ? t` Cerró ${closed.length} de prueba: ${closed.slice(0, SHOWN).map((entry) => entry.command.slice(0, 80)).join("; ")}.` : ""}`,
    p`${left.length ? t` Siguen abiertos ${left.length}, que pueden ser un servicio: ${left.slice(0, SHOWN).map(describe).join("; ")}${either(left.length > SHOWN, "; …", "")}. Díselo al propietario y cierra sólo lo que él diga: nilo processes:list da la orden de cada uno.` : ""}`);
}
