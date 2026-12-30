import { p, t } from "#core/texts";
import { machineDockerEnvironment } from "#execution/docker-access";
import { redactSecrets } from "#execution/redact-secrets";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { WINDOWS_BUSY, readJson, writeJsonAtomic } from "#core/json";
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
 * Desde DC1 (1.8.0) el proyecto puede decir además cómo se comprueba que responde
 * (`verify`), cómo se vuelve a lo anterior si no (`rollback`) y qué ficheros que git
 * no guarda necesita (`files`). Todo entra en lo que se autoriza. Desde el chat se
 * publica un commit desde una copia (`#chat/deploy-order`) con esta misma vía.
 *
 * Este módulo es el dueño del estado (`.Nilo/runtime/deploy.json`: lo pendiente,
 * el último intento y lo publicado que espera su recorrido). La regla de la autorización es de
 * `#execution/authorized-command`; aquí sólo se dice su ámbito y su sitio.
 */

export const DEPLOY_SCHEMA_VERSION = "1.0.0";
const OUTPUT_TAIL = 4000;
const now = () => new Date().toISOString();
/** Lo que un servicio recién publicado tiene para responder, y cada cuánto se le pregunta. */
const ANSWER_MS = 60_000;
const ANSWER_EVERY_MS = 3_000;
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

const statePath = (root) => join(harnessPaths(root).runtime, "deploy.json");
const AUTHORIZATION = { scope: "deploy", configPath: ["deploy"] };

/**
 * Ejecuta un comando del proyecto en el shell, con límite de tiempo. Nunca lanza.
 * Al vencer se cierra con todo lo que lanzó. Lo que deja en marcha al terminar a
 * tiempo también se cierra, salvo con `keep` y su `logFile` (ver `runOwned`).
 * `heavy` (`{ root, minimum }`): pide antes turno a la máquina (RC2, 1.8.0).
 */
export async function runShell(command, { cwd, timeoutMs = 10 * 60_000, keep = false, logFile = null, heavy = null, env = undefined } = {}) {
  const options = { command, shell: true, cwd, timeoutMs, keep, logFile, ...(env ? { env } : {}) };
  const result = await (heavy ? runHeavy({ ...options, ...heavy, program: command.slice(0, 80) }) : runOwned(options));
  return { exit_code: result.timedOut ? -1 : result.code ?? -1, started_at: result.started_at, finished_at: result.finished_at,
    output: result.error ?? (result.timedOut ? t`${result.output}\ntimeout tras ${timeoutMs} ms` : result.output),
    ...(result.closed.length ? { closed: result.closed } : {}), ...(result.problems ? { problems: result.problems } : {}) };
}

/**
 * Un despliegue: los servicios que arranca siguen, y su salida va a un fichero
 * propio que pueden seguir usando. Se borra el de los anteriores que ya nadie usa.
 */
async function deployShell(root, command, { env, head }) {
  const directory = join(harnessPaths(root).runtime, "deploy");
  const logFile = join(directory, `${now().replaceAll(/[:.]/g, "-")}.log`);
  for (const name of await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; })) {
    // En Windows, el que un servicio tiene abierto no se deja borrar: sigue siendo suyo.
    await rm(join(directory, name), { force: true }).catch((error) => { if (!WINDOWS_BUSY.has(error.code)) throw error; });
  }
  return runShell(command, { cwd: root, keep: true, logFile, env: deployEnvironment(env, root, head) });
}

/** Lo que la orden de publicar puede necesitar y no ve desde una copia: la carpeta de siempre y qué versión es. */
export const deployEnvironment = (env, root, commit) => ({ ...machineDockerEnvironment(env), NILO_DEPLOY_PROJECT: root, ...(commit ? { NILO_DEPLOY_COMMIT: commit } : {}) });

const invalid = (detail) => new Error(`DEPLOY-CONFIG-INVALID: ${detail}`);
const optionalText = (value, name) => {
  if (value !== null && typeof value !== "string") throw invalid(t`config.deploy.${name} es un comando`);
  return value?.trim() || null;
};
/** Una ruta del proyecto, relativa y sin salir de él. */
const projectFile = (value) => {
  const path = typeof value === "string" ? value.trim().replaceAll("\\", "/").replace(/^\.\//, "") : "";
  if (!path || /^(?:\/|[A-Za-z]:)|[\n\r`]/.test(path) || path.split("/").some((part) => ["", ".", ".."].includes(part))) throw invalid(t`${JSON.stringify(value)} no es un fichero de este proyecto (config.deploy.files)`);
  return path;
};

/** Cómo se despliega el proyecto: `{ command, verify, rollback, files }`, o null si no lo declara. */
export async function deployPlan(root) {
  const { command = null, verify = null, rollback = null, files = [] } = (await readJson(harnessPaths(root).config).catch(() => null))?.deploy ?? {};
  if (command === null) return null;
  if (typeof command !== "string" || !command.trim()) throw invalid(t("config.deploy.command es el comando que despliega el proyecto (nilo deploy:config --command TEXT)"));
  if (!Array.isArray(files)) throw invalid(t("config.deploy.files es una lista de ficheros del proyecto"));
  return { command: command.trim(), verify: optionalText(verify, "verify"), rollback: optionalText(rollback, "rollback"), files: files.map(projectFile) };
}

/** El plan entero, tal como se lee y se autoriza. Sin nada más que el comando es el comando: lo autorizado antes de DC1 sigue valiendo. */
export function planText({ command, verify, rollback, files }) {
  if (!verify && !rollback && !files.length) return command;
  return [t`publicar: ${command}`, ...(verify ? [t`comprobar que responde: ${verify}`] : []), ...(rollback ? [t`si falla, volver atrás: ${rollback}`] : []), ...(files.length ? [t`con estos ficheros: ${files.join(", ")}`] : [])].join("\n");
}

/** El comando de despliegue del proyecto, o null si no declara ninguno. */
export const deployCommand = async (root) => (await deployPlan(root))?.command ?? null;

const emptyState = () => ({ schema_version: DEPLOY_SCHEMA_VERSION, pending: [], last: null });

/** Lo pendiente de desplegar y el último intento. */
export async function readDeployState(root) {
  const path = statePath(root);
  return (await exists(path)) ? readJson(path) : emptyState();
}

/**
 * En qué quedó publicar, para quien lo enseña: `FAILED` si falló la última vez,
 * `PENDING` si hay algo aprobado sin publicar, `LIVE_FAILED` si lo publicado no pasó su
 * recorrido, `UNVERIFIED` si lo espera, `DEPLOYED`, o null si no hubo nada.
 */
export function deployOutcome({ last = null, pending = [], unverified = [], live = null } = {}) {
  if (last && !last.passed) return "FAILED";
  if (pending.length) return "PENDING";
  if (unverified.length) return live && !live.passed && Date.parse(live.at) >= Date.parse(last?.at) ? "LIVE_FAILED" : "UNVERIFIED";
  return last ? "DEPLOYED" : null;
}

/** Los bloques cuyo recorrido (PP2, 1.8.0) falta; si ninguno, los de la última publicación que salió bien. */
export const liveTargets = ({ unverified = [], last = null }) => (unverified.length ? unverified.map((entry) => entry.block) : last?.passed ? last.blocks : []);

/** Guarda el resultado del recorrido de `blocks`. Pasado, ya no lo esperan, salvo que se publicaran de nuevo entretanto. */
export const recordLive = (root, { blocks, ...result }) => mutateState(root, (state) => {
  if (result.passed) state.unverified = (state.unverified ?? []).filter((entry) => !blocks.includes(entry.block) || Date.parse(entry.at) > Date.parse(result.at));
  state.live = { ...result, blocks };
});

/** Lo que el recorrido de `at` dejó sin limpiar, o null si no queda nada suyo (PP3, 1.8.0). */
export const recordLeftovers = (root, at, entry) => mutateState(root, (state) => {
  const others = (state.leftovers ?? []).filter((left) => left.at !== at);
  state.leftovers = entry ? [...others, { at, ...entry }] : others;
});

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
export async function deployAuthorization(root, plan = null) {
  const current = plan ?? await deployPlan(root);
  return commandAuthorization(root, { ...AUTHORIZATION, command: current && planText(current) });
}

/** Añade al gate del proyecto la pregunta del plan vigente, si no la tiene. */
function askAuthorization(root, plan) {
  return askCommandAuthorization(root, { scope: AUTHORIZATION.scope, command: planText(plan), header: () => t("Publicar"),
    question: () => t("¿Autorizas que Nilo publique cada cambio aprobado por el revisor, con la forma de publicar que tiene configurada este proyecto?") });
}

/**
 * `nilo deploy:config [--command TEXT] [--verify TEXT] [--rollback TEXT] [--path FILE ...]`:
 * sin opciones, el plan y su autorización; con ellas, lo cambia y pregunta su
 * autorización en el gate del proyecto. Lo que no se nombra se queda como está, y
 * un valor vacío quita el suyo. Un plan nuevo no hereda la autorización del anterior.
 */
export async function configureDeploy({ project = ".", command, verify, rollback, files } = {}) {
  const root = await resolveProject(project);
  const current = await deployPlan(root);
  if ([command, verify, rollback, files].every((value) => value === undefined)) {
    return { command: null, ...current, authorization: await deployAuthorization(root, current), state: await readDeployState(root) };
  }
  if (command !== undefined && (typeof command !== "string" || !command.trim())) throw invalid(t("--command es el comando que despliega el proyecto"));
  if (command === undefined && !current) throw invalid(t("primero, el comando que despliega el proyecto: nilo deploy:config --command TEXT"));
  const chosen = (value, name) => (value === undefined ? current?.[name] ?? null : optionalText(value, name));
  const plan = { command: command?.trim() ?? current.command, verify: chosen(verify, "verify"), rollback: chosen(rollback, "rollback"),
    files: files === undefined ? current?.files ?? [] : [...new Set(files.filter((path) => path !== "").map(projectFile))] };
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  const authorizedBy = carriedAuthorization(config, AUTHORIZATION.configPath, planText(plan));
  await writeJsonAtomic(file, { ...config, deploy: { command: plan.command, ...(plan.verify ? { verify: plan.verify } : {}), ...(plan.rollback ? { rollback: plan.rollback } : {}),
    ...(plan.files.length ? { files: plan.files } : {}), authorized_by: authorizedBy } });
  const authorization = await deployAuthorization(root, plan);
  if (authorization.status === "unasked") await askAuthorization(root, plan);
  return { ...plan, authorization: await deployAuthorization(root, plan),
    ...(authorization.status === "authorized" ? {} : { human_gate: `nilo human-gate:list --initiative ${PROJECT_GATE}` }) };
}

/**
 * Lo que el PASS de un bloque deja por desplegar: sus commits, si el proyecto
 * declara un despliegue y el propietario no lo negó. Devuelve lo que se anota en
 * la entrada de la auditoría (`pending` o `denied`), o null sin despliegue.
 */
export async function deployAfterPass(root, block, commits) {
  const plan = await deployPlan(root);
  if (!plan || !commits.length) return null;
  const authorization = await deployAuthorization(root, plan);
  if (authorization.status === "denied") return "denied";
  if (authorization.status === "unasked") await askAuthorization(root, plan);
  await mutateState(root, (state) => {
    const entry = state.pending.find((item) => item.block === block);
    if (entry) entry.commits = [...new Set([...entry.commits, ...commits])];
    else state.pending.push({ block, commits, since: now() });
  });
  return "pending";
}

/** El plan y lo pendiente, si se puede desplegar ahora; si no, el error que lo dice. */
export async function deployReady(root, { env = process.env } = {}) {
  // Lo desatendido no despliega (L1, 21.6.0): espera a que entre el propietario.
  await assertNotUnattended(root, t("desplegar"), { env });
  const plan = await deployPlan(root);
  if (!plan) throw new Error(t("DEPLOY-NOT-CONFIGURED: el proyecto no declara cómo se despliega (nilo deploy:config --command TEXT)"));
  const { pending } = await readDeployState(root);
  if (!pending.length) throw new Error(t("DEPLOY-NOTHING-PENDING: ningún bloque aprobado espera despliegue"));
  const authorization = await deployAuthorization(root, plan);
  if (authorization.status === "denied") {
    throw new Error(t`DEPLOY-DENIED: el propietario no autorizó desplegar con este comando (${authorization.question_id}); no se ejecutó nada`);
  }
  if (authorization.status !== "authorized") {
    const question = await askAuthorization(root, plan);
    throw new Error(t(p`HUMAN-GATE-AUTHORIZATION-PENDING: desplegar actúa fuera de la máquina y espera la autorización del propietario `,
      p`(${question.id} del gate del proyecto); no se ejecutó nada. Pregúntala: nilo human-gate:list --initiative ${PROJECT_GATE}`));
  }
  return { plan, pending };
}

/** Repite la comprobación hasta que lo publicado responda o se acabe su plazo. */
async function untilAnswers(run, command, { answerMs, everyMs }) {
  for (const until = Date.now() + answerMs; ;) {
    const result = await run(command, { checks: true });
    if (result.exit_code === 0 || Date.now() >= until) return result;
    await pause(everyMs);
  }
}

/**
 * Publica lo pendiente con `run(comando, { checks })`, de uno en uno: corre el
 * comando, comprueba que responde y, si algo falla, vuelve atrás; cada cosa sólo si
 * el proyecto dice cómo. Deja el resultado en el registro de cada bloque; un fallo
 * deja lo pendiente como estaba. `restored` dice si lo anterior responde: null si
 * no se volvió o no hay con qué comprobarlo.
 */
export async function publish(root, { plan, pending }, { run, head, answerMs = ANSWER_MS, everyMs = ANSWER_EVERY_MS }) {
  let entered = false;
  try {
    return await withLock(harnessPaths(root).locks, "deploy-run", () => { entered = true; return attemptDeploy(root, plan, pending, { run, head, answerMs, everyMs }); }, { timeoutMs: 0 });
  } catch (error) {
    if (entered || error.code !== "LOCK-BUSY") throw error;
    throw new Error(t("DEPLOY-RUNNING: este proyecto ya se está desplegando; espera a que termine"));
  }
}

async function attemptDeploy(root, { command, verify, rollback }, pending, { run, head, answerMs, everyMs }) {
  const said = (title, { exit_code: code, output }) => t`— ${title} (código ${code}):\n${String(output ?? "").trim()}`;
  let result = await run(command, { checks: false });
  const steps = [said(t("publicar"), result)];
  if (result.exit_code === 0 && verify) {
    result = await untilAnswers(run, verify, { answerMs, everyMs });
    steps.push(said(t("comprobar que responde"), result));
  }
  const passed = result.exit_code === 0;
  const reason = redactSecrets(String(result.output ?? "")).trim().split("\n").slice(-3).join(" | ").slice(0, 300);
  let rolledBack = null;
  let restored = null;
  if (!passed && rollback) {
    const back = await run(rollback, { checks: false });
    steps.push(said(t("volver atrás"), back));
    rolledBack = back.exit_code === 0;
    if (rolledBack && verify) {
      const again = await untilAnswers(run, verify, { answerMs, everyMs });
      steps.push(said(t("comprobar lo anterior"), again));
      restored = again.exit_code === 0;
    }
  }
  const blocks = pending.map((entry) => entry.block);
  const walked = Boolean((await readJson(harnessPaths(root).config)).live_verification);
  const attempt = { at: now(), command, exit_code: result.exit_code, passed, head, blocks,
    output: redactSecrets(steps.length === 1 ? String(result.output ?? "") : steps.join("\n")).slice(-OUTPUT_TAIL), ...(passed ? {} : { reason }), ...(rolledBack === null ? {} : { rolled_back: rolledBack, restored }) };
  for (const entry of pending) {
    await appendBlockEntry(root, entry.block, { kind: "deploy", at: attempt.at, command, exit_code: attempt.exit_code, passed,
      commits: entry.commits, head, output: attempt.output });
  }
  await mutateState(root, (state) => {
    if (passed) {
      state.pending = state.pending.filter((entry) => !blocks.includes(entry.block));
      if (walked) state.unverified = [...(state.unverified ?? []).filter((entry) => !blocks.includes(entry.block)), ...blocks.map((block) => ({ block, at: attempt.at }))];
    }
    state.last = attempt;
  });
  return { status: passed ? "DEPLOYED" : "FAILED", ...attempt,
    ...(passed ? {} : { next: t("lo pendiente sigue pendiente: corrige la causa y vuelve a desplegar con nilo deploy") }) };
}

/**
 * `nilo deploy`: despliega todo lo pendiente con el plan del proyecto, desde la
 * raíz, una vez. Sin la autorización del propietario no ejecuta nada.
 */
export async function runDeploy({ project = ".", runCommand = null, env = process.env, answerMs, everyMs } = {}) {
  const root = await resolveProject(project);
  const ready = await deployReady(root, { env });
  const head = await scmFor(root).headId();
  const run = runCommand ? (command) => runCommand(command, { cwd: root })
    : (command, { checks }) => (checks ? runShell(command, { cwd: root, timeoutMs: ANSWER_MS, env: deployEnvironment(env, root, head) }) : deployShell(root, command, { env, head }));
  return publish(root, ready, { run, head, answerMs, everyMs });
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
    return { blocker: { code: "DEPLOY-AUTHORIZATION-PENDING", detail: t(p`${blocks.join(", ")} aprobados esperan desplegarse y el propietario no ha `,
      "autorizado el comando de despliegue: pregúntalo en lote con el resto del Human-Gate"), command: `nilo human-gate:list --initiative ${PROJECT_GATE}` } };
  }
  if (authorization.status !== "authorized") return null;
  const newest = Math.max(...state.pending.map((entry) => Date.parse(entry.since)));
  if (state.last && !state.last.passed && Date.parse(state.last.at) >= newest) {
    return { blocker: { code: "DEPLOY-FAILED", detail: t(p`el último despliegue falló (exit ${state.last.exit_code}) y ${blocks.join(", ")} siguen sin `,
      p`desplegar: ${state.last.reason ?? state.last.output.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`), command: "nilo deploy" } };
  }
  return { step: { do: t`Desplegar lo aprobado y commiteado: ${blocks.join(", ")}`, command: "nilo deploy",
    why: t(p`${blocks.join(", ")} pasaron su auditoría y están commiteados; el propietario autorizó el despliegue. Lo ejecuta el orchestrator una vez `,
      "para todo lo pendiente y el resultado queda en el registro de cada bloque; un fallo lo deja pendiente") } };
}
