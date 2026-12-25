import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { chatPaths } from "#chat/conversation";
import { shownPath } from "#chat/wall";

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
  return { show: [], ...(await readAll(env))[root] };
}

export function updateChatProject(root, change, env = process.env) {
  return withLock(chatPaths(env).locks, "projects", async () => {
    const projects = await readAll(env);
    const project = { show: [], ...projects[root] };
    change(project);
    await writeJsonAtomic(projectsPath(env), { schema_version: "1.0.0", projects: { ...projects, [root]: project } });
    return project;
  });
}

/** Los proyectos que el propietario abrió al chat y siguen en su sitio. */
export async function openChatProjects(env = process.env) {
  const open = Object.entries(await readAll(env)).filter(([, project]) => project.open === true).map(([root]) => root);
  const present = await Promise.all(open.map((root) => exists(harnessPaths(root).config)));
  return open.filter((_, index) => present[index]).sort();
}

/** `nilo chat:project [--allow|--deny] [--secrets|--no-secrets] [--show RUTA] [--hide RUTA]`: si se alcanza desde el chat y lo que el agente ve, además del proyecto, cuando trabaja desde ahí. */
export async function configureChatProject({ project = ".", open = null, secrets = null, show = null, hide = null, env = process.env } = {}) {
  const root = await resolveProject(project);
  if (open === null && secrets === null && show === null && hide === null) return { project: root, open: false, secrets: false, ...(await readChatProject(root, env)) };
  const path = show === null ? null : shownPath(show, { env });
  const kept = await updateChatProject(root, (current) => {
    if (open !== null) current.open = open;
    if (secrets !== null) current.secrets = secrets;
    if (hide !== null && !current.show.includes(hide)) throw new Error(`CHAT-HIDE-UNKNOWN: ${hide} no es una ruta que se enseñe; hay: ${current.show.join(", ") || "ninguna"}`);
    current.show = [...new Set([...current.show.filter((entry) => entry !== hide), ...(path ? [path] : [])])];
  }, env);
  return { project: root, open: false, secrets: false, ...kept };
}
