import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { runHeavy } from "#core/machine-load";
import { runOwned } from "#core/owned-command";
import { scmFor } from "#core/scm";
import { appendBlockEntry } from "#work/block-record";
import { PROJECT_GATE } from "#work/human-gate";
import { askCommandAuthorization, carriedAuthorization, commandAuthorization } from "#execution/authorized-command";
import { assertNotUnattended } from "#autonomy/unattended-store";

/**
 * Despliegue tras el PASS (F3, 15.0.0).
 *
 * Flash desplegaba antes de que nadie juzgara el código; el flujo normal no
 * desplegaba nunca. Aquí el despliegue sigue al juez: el PASS de un bloque
 * commitea sus units y, si el proyecto declara cómo se despliega
 * (`config.deploy.command`), deja el bloque pendiente de desplegar. `next` lo
 * propone al orchestrator y `nilo deploy` lo ejecuta, una vez para todo lo
 * pendiente, y escribe el resultado en el registro de cada bloque.
 *
 * El comando actúa fuera de la máquina: lo autoriza el propietario una vez en el
 * gate del proyecto (`PROJECT_GATE`), no en el de una initiative, que se archiva
 * al cerrarse. La autorización vale para ese comando: cambiarlo la vuelve a
 * pedir. Un despliegue que falla no cierra nada: lo pendiente sigue pendiente,
 * con la salida en el registro, hasta que uno pase.
 *
 * Este módulo es el dueño del estado (`.Nilo/runtime/deploy.json`: lo pendiente
 * y el último intento). La regla de la autorización es de
 * `#execution/authorized-command`; aquí sólo se dice su ámbito y su sitio.
 */

export const DEPLOY_SCHEMA_VERSION = "1.0.0";
const OUTPUT_TAIL = 4000;
const now = () => new Date().toISOString();

const statePath = (root) => join(harnessPaths(root).runtime, "deploy.json");
const AUTHORIZATION = { scope: "deploy", configPath: ["deploy"] };

/**
 * Ejecuta un comando del proyecto en el shell, con límite de tiempo. Nunca lanza.
 * Al vencer se cierra con todo lo que lanzó. Lo que deja en marcha al terminar a
 * tiempo también se cierra, salvo con `keep` y su `logFile` (ver `runOwned`).
 * `heavy` (`{ root, minimum }`): pide antes turno a la máquina (RC2, 1.8.0).
 */
export async function runShell(command, { cwd, timeoutMs = 10 * 60_000, keep = false, logFile = null, heavy = null } = {}) {
  const options = { command, shell: true, cwd, timeoutMs, keep, logFile };
  const result = await (heavy ? runHeavy({ ...options, ...heavy, program: command.slice(0, 80) }) : runOwned(options));
  return { exit_code: result.timedOut ? -1 : result.code ?? -1, started_at: result.started_at, finished_at: result.finished_at,
    output: result.error ?? (result.timedOut ? `${result.output}\ntimeout tras ${timeoutMs} ms` : result.output),
    ...(result.closed.length ? { closed: result.closed } : {}), ...(result.problems ? { problems: result.problems } : {}) };
}

/**
 * Un despliegue: los servicios que arranca siguen, y su salida va a un fichero
 * propio que pueden seguir usando. Se borra el de los anteriores que ya nadie usa.
 */
async function deployShell(root, command) {
  const directory = join(harnessPaths(root).runtime, "deploy");
  const logFile = join(directory, `${now().replaceAll(/[:.]/g, "-")}.log`);
  for (const name of await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; })) {
    // En Windows, el que un servicio tiene abierto no se deja borrar: sigue siendo suyo.
    await rm(join(directory, name), { force: true }).catch((error) => { if (!["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error; });
  }
  return runShell(command, { cwd: root, keep: true, logFile });
}

/** El comando de despliegue del proyecto, o null si no declara ninguno. */
export async function deployCommand(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const command = config?.deploy?.command ?? null;
  if (command !== null && (typeof command !== "string" || !command.trim())) {
    throw new Error("DEPLOY-CONFIG-INVALID: config.deploy.command es el comando que despliega el proyecto (nilo deploy:config --command TEXT)");
  }
  return command?.trim() ?? null;
}

const emptyState = () => ({ schema_version: DEPLOY_SCHEMA_VERSION, pending: [], last: null });

/** Lo pendiente de desplegar y el último intento. */
export async function readDeployState(root) {
  const path = statePath(root);
  return (await exists(path)) ? readJson(path) : emptyState();
}

async function mutateState(root, mutate) {
  return withLock(harnessPaths(root).locks, "deploy", async () => {
    const state = await readDeployState(root);
    const result = await mutate(state);
    await writeJsonAtomic(statePath(root), state);
    return result;
  });
}

/**
 * La autorización del comando vigente: `authorized`, `denied`, `pending` (la
 * pregunta espera al propietario) o `unasked`. La respuesta vive en el gate del
 * proyecto; la de este comando, ya respondida, se copia a
 * `config.deploy.authorized_by` para que el gate pueda seguir creciendo.
 */
export async function deployAuthorization(root, command = null) {
  const current = command ?? await deployCommand(root);
  return commandAuthorization(root, { ...AUTHORIZATION, command: current });
}

/** Añade al gate del proyecto la pregunta del comando vigente, si no la tiene. */
function askAuthorization(root, command) {
  return askCommandAuthorization(root, { scope: AUTHORIZATION.scope, command, header: "Publicar",
    question: "¿Autorizas que Nilo publique cada cambio aprobado por el revisor, con la forma de publicar que tiene configurada este proyecto?" });
}

/**
 * `nilo deploy:config [--command TEXT]`: sin --command, el comando y su
 * autorización; con él, lo fija y pregunta su autorización en el gate del
 * proyecto. Un comando nuevo no hereda la autorización del anterior.
 */
export async function configureDeploy({ project = ".", command } = {}) {
  const root = await resolveProject(project);
  if (command === undefined) {
    const current = await deployCommand(root);
    return { command: current, authorization: await deployAuthorization(root, current), state: await readDeployState(root) };
  }
  if (typeof command !== "string" || !command.trim()) throw new Error("DEPLOY-CONFIG-INVALID: --command es el comando que despliega el proyecto");
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  const authorizedBy = carriedAuthorization(config, AUTHORIZATION.configPath, command);
  await writeJsonAtomic(file, { ...config, deploy: { command: command.trim(), authorized_by: authorizedBy } });
  const authorization = await deployAuthorization(root, command.trim());
  if (authorization.status === "unasked") await askAuthorization(root, command.trim());
  return { command: command.trim(), authorization: await deployAuthorization(root, command.trim()),
    ...(authorization.status === "authorized" ? {} : { human_gate: `nilo human-gate:list --initiative ${PROJECT_GATE}` }) };
}

/**
 * Lo que el PASS de un bloque deja por desplegar: sus commits, si el proyecto
 * declara un despliegue y el propietario no lo negó. Devuelve lo que se anota en
 * la entrada de la auditoría (`pending` o `denied`), o null sin despliegue.
 */
export async function deployAfterPass(root, block, commits) {
  const command = await deployCommand(root);
  if (!command || !commits.length) return null;
  const authorization = await deployAuthorization(root, command);
  if (authorization.status === "denied") return "denied";
  if (authorization.status === "unasked") await askAuthorization(root, command);
  await mutateState(root, (state) => {
    const entry = state.pending.find((item) => item.block === block);
    if (entry) entry.commits = [...new Set([...entry.commits, ...commits])];
    else state.pending.push({ block, commits, since: now() });
  });
  return "pending";
}

/**
 * `nilo deploy`: despliega todo lo pendiente con el comando del proyecto, desde
 * la raíz, una vez. Sin la autorización del propietario no ejecuta nada. El
 * resultado va al registro de cada bloque desplegado; un fallo deja lo
 * pendiente como estaba.
 */
export async function runDeploy({ project = ".", runCommand = null, env = process.env } = {}) {
  const root = await resolveProject(project);
  // Lo desatendido no despliega (L1, 21.6.0): espera a que entre el propietario.
  await assertNotUnattended(root, "desplegar", { env });
  const command = await deployCommand(root);
  if (!command) throw new Error("DEPLOY-NOT-CONFIGURED: el proyecto no declara cómo se despliega (nilo deploy:config --command TEXT)");
  const { pending } = await readDeployState(root);
  if (!pending.length) throw new Error("DEPLOY-NOTHING-PENDING: ningún bloque aprobado espera despliegue");
  const authorization = await deployAuthorization(root, command);
  if (authorization.status === "denied") {
    throw new Error(`DEPLOY-DENIED: el propietario no autorizó desplegar con este comando (${authorization.question_id}); no se ejecutó nada`);
  }
  if (authorization.status !== "authorized") {
    const question = await askAuthorization(root, command);
    throw new Error(`HUMAN-GATE-AUTHORIZATION-PENDING: desplegar actúa fuera de la máquina y espera la autorización del propietario `
      + `(${question.id} del gate del proyecto); no se ejecutó nada. Pregúntala: nilo human-gate:list --initiative ${PROJECT_GATE}`);
  }
  const scm = scmFor(root);
  const head = await scm.headId();
  const result = await (runCommand ? runCommand(command, { cwd: root }) : deployShell(root, command));
  const passed = result.exit_code === 0;
  const blocks = pending.map((entry) => entry.block);
  const attempt = { at: result.finished_at ?? now(), command, exit_code: result.exit_code, passed, head, blocks,
    output: String(result.output ?? "").slice(-OUTPUT_TAIL) };
  for (const entry of pending) {
    await appendBlockEntry(root, entry.block, { kind: "deploy", at: attempt.at, command, exit_code: attempt.exit_code, passed,
      commits: entry.commits, head, output: attempt.output });
  }
  await mutateState(root, (state) => {
    if (passed) state.pending = state.pending.filter((entry) => !blocks.includes(entry.block));
    state.last = attempt;
  });
  return { status: passed ? "DEPLOYED" : "FAILED", ...attempt,
    ...(passed ? {} : { next: "lo pendiente sigue pendiente: corrige la causa y vuelve a desplegar con nilo deploy" }) };
}

/**
 * Lo que `next` dice del despliegue: el paso, si hay algo aprobado que desplegar
 * y nada lo impide, o el bloqueo que lo retiene (la autorización o el último
 * intento fallido). Null si no hay nada pendiente.
 */
export async function deployStep(root) {
  const state = await readDeployState(root);
  if (!state.pending.length) return null;
  const blocks = state.pending.map((entry) => entry.block);
  const authorization = await deployAuthorization(root);
  if (["pending", "unasked"].includes(authorization.status)) {
    return { blocker: { code: "DEPLOY-AUTHORIZATION-PENDING", detail: `${blocks.join(", ")} aprobados esperan desplegarse y el propietario no ha `
      + "autorizado el comando de despliegue: pregúntalo en lote con el resto del Human-Gate", command: `nilo human-gate:list --initiative ${PROJECT_GATE}` } };
  }
  if (authorization.status !== "authorized") return null;
  const newest = Math.max(...state.pending.map((entry) => Date.parse(entry.since)));
  if (state.last && !state.last.passed && Date.parse(state.last.at) >= newest) {
    return { blocker: { code: "DEPLOY-FAILED", detail: `el último despliegue falló (exit ${state.last.exit_code}) y ${blocks.join(", ")} siguen sin `
      + `desplegar: ${state.last.output.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`, command: "nilo deploy" } };
  }
  return { step: { do: `Desplegar lo aprobado y commiteado: ${blocks.join(", ")}`, command: "nilo deploy",
    why: `${blocks.join(", ")} pasaron su auditoría y están commiteados; el propietario autorizó el despliegue. Lo ejecuta el orchestrator una vez `
      + "para todo lo pendiente y el resultado queda en el registro de cada bloque; un fallo lo deja pendiente" } };
}
