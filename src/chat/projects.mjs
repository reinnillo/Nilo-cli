import { basename, join, sep } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { storedRoot } from "#core/host-paths";
import { containingProject, exists, harnessPaths, resolveProject } from "#core/paths";
import { installedProjects } from "#autonomy/installed-projects";
import { chatPaths } from "#chat/conversation";
import { shownPath } from "#chat/wall";
import { t } from "#core/texts";

/**
 * Lo que el propietario decide de cada proyecto para el chat (CH2, 1.7.5), en
 * `NILO_HOME/chat/projects.json`, donde el agente no llega: las rutas de más que
 * enseña el encierro (`show`) y el repositorio de GitHub que se vio la primera vez
 * (`repository`, `login`): consultar ése no pregunta, y otro sí, aunque el agente
 * cambie el remoto. `secrets`: los programas del proyecto leen ahí sus ficheros con claves
 * (EV1, 1.8.0); si no, están tapados. `open` dice si se alcanza desde el chat (CH4): ninguno, hasta que él lo abre.
 */
const projectsPath = (env) => join(chatPaths(env).home, "projects.json");

const readAll = async (env) => ((await exists(projectsPath(env))) ? (await readJson(projectsPath(env))).projects ?? {} : {});

export async function readChatProject(root, env = process.env) {
  return { show: [], ...(await readAll(env))[storedRoot(root, env)] };
}

export function updateChatProject(root, change, env = process.env) {
  return withLock(chatPaths(env).locks, "projects", async () => {
    const projects = await readAll(env);
    const key = storedRoot(root, env);
    const project = { show: [], ...projects[key] };
    change(project);
    await writeJsonAtomic(projectsPath(env), { schema_version: "1.0.0", projects: { ...projects, [key]: project } });
    return project;
  });
}

/** Los proyectos que el propietario abrió al chat y siguen en su sitio. */
export async function openChatProjects(env = process.env) {
  const open = Object.entries(await readAll(env)).filter(([, project]) => project.open === true).map(([root]) => root);
  const present = await Promise.all(open.map((root) => exists(harnessPaths(root).config)));
  return open.filter((_, index) => present[index]).sort();
}

/** Cómo se nombra un proyecto en el chat: por su carpeta, y con las de encima si otro de `all` se llama igual (CP1, 1.8.0). */
export function projectName(root, all = []) {
  const parts = root.split(sep).filter(Boolean);
  const tail = (path, size) => path.split(sep).filter(Boolean).slice(-size).join("/").toLowerCase();
  let size = 1;
  while (size < parts.length && all.some((other) => other !== root && tail(other, size) === tail(root, size))) size += 1;
  return size === 1 ? basename(root) : parts.slice(-size).join("/");
}

/**
 * `nilo chat:project --allow --all` (CP1, 1.8.0): abre los de este equipo, menos los que
 * él quite. Sin una persona delante sólo enseña cuáles serían, salvo con `yes`.
 * Los que se instalen después no se abren solos.
 */
export async function openAllProjects({ project = ".", ui = null, yes = false, env = process.env } = {}) {
  const here = await containingProject(project).catch(() => null);
  const open = await openChatProjects(env);
  const found = (await installedProjects({ others: [...open, ...(here ? [here] : [])], env })).sort();
  const missing = found.filter((root) => !open.includes(root));
  const missed = t("Si falta alguno, abre una sesión en él o ponlo al día con nilo upgrade, y repite");
  if (!missing.length) return { all: true, projects: open, opened: [], would_open: [], note: missed };
  let chosen = missing;
  if (ui && !yes) {
    ui.say([...(open.length ? [{ title: t("Ya están abiertos al chat") }, { list: open }] : []), { title: t("Proyectos que puedo abrir al chat") }, ...missing.map((root, index) => `  ${index + 1}. ${root}`), { text: `${missed}.`, color: "dim" }]);
    for (;;) {
      const answer = (await ui.ask(t("¿Cuáles no? Escribe sus números separados por comas, o Intro para abrirlos todos: "))).trim();
      const numbers = answer.split(/[\s,]+/).filter(Boolean).map(Number);
      if (numbers.some((number) => !missing[number - 1])) { ui.say([t`Son números del 1 al ${missing.length}.`]); continue; }
      chosen = missing.filter((_, index) => !numbers.includes(index + 1));
      break;
    }
  } else if (!yes) return { all: true, projects: open, opened: [], would_open: missing, next: "nilo chat:project --allow --all --yes", note: missed };
  for (const root of chosen) await updateChatProject(root, (current) => { current.open = true; }, env);
  return { all: true, projects: await openChatProjects(env), opened: chosen, would_open: [], note: missed };
}

/** `nilo chat:project [--allow|--deny] [--secrets|--no-secrets] [--show RUTA] [--hide RUTA]`: si se alcanza desde el chat y lo que el agente ve, además del proyecto, cuando trabaja desde ahí. */
export async function configureChatProject({ project = ".", open = null, secrets = null, show = null, hide = null, env = process.env } = {}) {
  const root = await resolveProject(project);
  if (open === null && secrets === null && show === null && hide === null) return { project: root, open: false, secrets: false, ...(await readChatProject(root, env)) };
  const path = show === null ? null : shownPath(show, { env });
  const kept = await updateChatProject(root, (current) => {
    if (open !== null) current.open = open;
    if (secrets !== null) current.secrets = secrets;
    if (hide !== null && !current.show.includes(hide)) throw new Error(t`CHAT-HIDE-UNKNOWN: ${hide} no es una ruta que se enseñe; hay: ${current.show.join(", ") || t("ninguna")}`);
    current.show = [...new Set([...current.show.filter((entry) => entry !== hide), ...(path ? [path] : [])])];
  }, env);
  return { project: root, open: false, secrets: false, ...kept };
}
