import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { minimumFreeMemory } from "#agents/admission";
import { t } from "#core/texts";
import { appendBlockEntry } from "#work/block-record";
import { withdrawSkips } from "#work/live-closing";
import { PROJECT_GATE } from "#work/human-gate";
import { redactSecrets } from "#execution/redact-secrets";
import { machineDockerEnvironment } from "#execution/docker-access";
import { commandTimeoutMinutes } from "#execution/execution";
import { liveTargets, readDeployState, recordLeftovers, recordLive, runShell } from "#execution/deploy";
import { LIVE_AUTHORIZATION as AUTHORIZATION, authorizationOf, checkedPlan, failure, livePlan, planText } from "#execution/live-step";
import { askCommandAuthorization, carriedAuthorization, requireCommandAuthorization } from "#execution/authorized-command";
import { PERSONA_ENV, testPersona, withPersonaSession } from "#execution/test-persona";

/**
 * El recorrido del sistema publicado (PP2, 1.8.0): la prueba del proyecto que lo usa
 * como un usuario, contra lo real y tras cada despliegue. La escribe el proyecto con su
 * herramienta; Nilo la corre con la cuenta de prueba (`#execution/test-persona`), guarda
 * lo que pasó en el registro de los bloques publicados y no la repite sola: un fallo es
 * un resultado. Qué espera su recorrido lo sabe `#execution/deploy`, dueño de lo publicado.
 */

const ASKED = { header: () => t("Probar"), question: () => t("¿Autorizas que, después de cada publicación, Nilo pruebe tu sistema real como un usuario, con la prueba que tiene configurada este proyecto?") };
const KEEP = 5;
const OUTPUT_TAIL = 4_000;
/** Más grande no se mira por dentro: no se guarda. */
const FILE_MAX = 64 * 1024 * 1024;

/** `nilo verify:config [--command TEXT] [--url URL] [--cleanup TEXT]`: sin opciones, el recorrido y su permiso; con ellas, lo cambia y lo pregunta. */
export async function configureLive({ project = ".", command, url, cleanup } = {}) {
  const root = await resolveProject(project);
  const current = await livePlan(root);
  if ([command, url, cleanup].every((value) => value === undefined)) return { live_verification: current, authorization: await authorizationOf(root, current), persona: (await testPersona(root))?.label ?? null, last: (await readDeployState(root)).live ?? null };
  const plan = checkedPlan({ command: command ?? current?.command, base_url: url ?? current?.base_url, cleanup_command: cleanup ?? current?.cleanup_command });
  if ([plan.command, plan.cleanup_command ?? ""].some((text) => redactSecrets(text) !== text)) throw failure("LIVE-SECRET-WRITTEN", t("la orden lleva una clave escrita y la leería cualquier agente: la cuenta de prueba va en nilo persona:config"));
  if ((await authorizationOf(root, plan)).status === "unasked") await askCommandAuthorization(root, { scope: AUTHORIZATION.scope, command: planText(plan), ...ASKED });
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  const { cleanup_command: cleaning, ...walk } = plan;
  await writeJsonAtomic(file, { ...config, live_verification: { ...walk, ...(cleaning ? { cleanup_command: cleaning } : {}), authorized_by: carriedAuthorization(config, AUTHORIZATION.configPath, planText(plan)) } });
  const authorization = await authorizationOf(root, plan);
  return { live_verification: plan, authorization, ...(authorization.status === "authorized" ? {} : { human_gate: `nilo human-gate:list --initiative ${PROJECT_GATE}` }) };
}

/** Los formatos comprimidos, por cómo empiezan: dentro puede ir la sesión y no se ve. */
const PACKED = [[0x50, 0x4b, 0x03, 0x04], [0x1f, 0x8b], [0x42, 0x5a, 0x68], [0x28, 0xb5, 0x2f, 0xfd], [0xfd, 0x37, 0x7a, 0x58], [0x37, 0x7a, 0xbc, 0xaf]];

/** Lo que dejó el recorrido, sin la sesión: del texto se tapa; lo que no se puede tapar o mirar, se quita y se dice. */
async function cleanEvidence(folder, cover) {
  const files = [];
  const removed = [];
  const walk = async (relative) => {
    for (const entry of await readdir(join(folder, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const path = join(folder, name);
      if (entry.isDirectory()) { await walk(name); continue; }
      const drop = async (why) => { await rm(path, { force: true }); removed.push({ file: name, why }); };
      if (!entry.isFile()) { await drop(t("no es un fichero")); continue; }
      if ((await stat(path)).size > FILE_MAX) { await drop(t("pesa demasiado")); continue; }
      const bytes = await readFile(path);
      if (cover && PACKED.some((start) => start.every((byte, index) => bytes[index] === byte))) { await drop(t("va comprimido y podría llevar la sesión de prueba")); continue; }
      if (cover?.within(bytes)) {
        if (bytes.subarray(0, 8_000).includes(0)) { await drop(t("llevaba la sesión de prueba")); continue; }
        await writeFile(path, cover.hide(bytes.toString("utf8")));
      }
      files.push(name);
    }
  };
  await walk("");
  return { files, removed };
}

/** Una carpeta por recorrido; se guardan los últimos y los que dejaron algo sin limpiar. */
async function evidenceFolder(root, at) {
  const parent = join(harnessPaths(root).runtime, "live");
  const folder = join(parent, at.replaceAll(/[:.]/g, "-"));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const kept = ((await readDeployState(root)).leftovers ?? []).map((left) => left.created);
  for (const name of (await readdir(parent)).sort().slice(0, -KEEP)) if (!kept.some((path) => path.includes(`/${name}/`))) await rm(join(parent, name), { recursive: true, force: true });
  return folder;
}

const CREATED = "creado.json";
const shown = (root, path) => path.slice(root.length + 1).replaceAll("\\", "/");

/** Una de las dos órdenes del recorrido, con lo que las dos reciben. */
const runOrder = async (root, plan, command, { env, folder, session }) => runShell(command, { cwd: root, timeoutMs: await commandTimeoutMinutes(root) * 60_000, heavy: { root, minimum: await minimumFreeMemory(root) },
  env: { ...machineDockerEnvironment(env), NILO_LIVE_URL: plan.base_url, NILO_LIVE_EVIDENCE: folder, NILO_LIVE_CREATED: join(folder, CREATED), ...(session ? { [PERSONA_ENV]: session.file } : {}) } });

/**
 * Quita del sistema real lo que creó un recorrido (PP3, 1.8.0): la orden del proyecto,
 * con la misma cuenta, así que el servidor no le deja tocar lo de nadie más. Devuelve
 * por qué quedó algo, o null.
 */
async function clean(root, plan, context) {
  const created = join(context.folder, CREATED);
  const list = await readFile(created, "utf8").catch(() => "");
  if (!plan.cleanup_command) return /^[\s[\]{}]*$/.test(list) ? null : t("el proyecto no dice cómo quitarlo");
  // Cortado a medias puede haber creado algo sin apuntarlo: la limpieza corre igual, con la lista vacía.
  if (!list) await writeFile(created, "[]");
  const { exit_code: code, output } = await runOrder(root, plan, plan.cleanup_command, context);
  return code === 0 ? null : t`la limpieza falló (código ${code}): ${(context.session?.hide ?? redactSecrets)(output ?? "").trim().slice(-400)}`;
}

/** Corre el recorrido una vez, y después su limpieza. `session` es la de la cuenta de prueba, o null si el proyecto no declara ninguna. */
async function walkThrough(root, plan, { env, folder, session, at }) {
  const hide = session?.hide ?? redactSecrets;
  const created = shown(root, join(folder, CREATED));
  if (plan.cleanup_command) await recordLeftovers(root, at, { created, running: process.pid });
  const result = await runOrder(root, plan, plan.command, { env, folder, session });
  const reason = await clean(root, plan, { env, folder, session });
  await recordLeftovers(root, at, reason ? { created, reason } : null);
  const evidence = await cleanEvidence(folder, session);
  const output = hide(result.output ?? "");
  const saved = await open(join(folder, "salida.txt"), "w");
  try { await saved.writeFile(output); } finally { await saved.close(); }
  return { exit_code: result.exit_code, output: output.slice(-OUTPUT_TAIL), files: [...new Set([...evidence.files, "salida.txt"])], ...(evidence.removed.length ? { removed: evidence.removed } : {}), ...(reason ? { left: { created, reason } } : {}) };
}

/** `nilo verify:live`: recorre lo publicado y guarda el resultado en los bloques que lo esperaban, o en los últimos publicados. */
export async function verifyLive({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  return alone(root, env, (plan) => attempt(root, plan, env));
}

/** `nilo verify:clean`: repite la limpieza de lo que quedó en el sistema real. */
export async function cleanLeftovers({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  return alone(root, env, async (plan) => {
    if (!plan.cleanup_command) throw failure("LIVE-CLEANUP-MISSING", t("el proyecto no dice cómo quitar lo que crea la prueba (nilo verify:config --cleanup TEXT)"));
    const { leftovers = [] } = await readDeployState(root);
    const each = async (session) => {
      const left = [];
      for (const { at, created } of leftovers) {
        const reason = await clean(root, plan, { env, session, folder: join(root, created, "..") });
        await recordLeftovers(root, at, reason ? { created, reason } : null);
        if (reason) left.push({ created, reason });
      }
      return { status: left.length ? "LEFTOVERS" : "CLEAN", cleaned: leftovers.length - left.length, left };
    };
    return leftovers.length && await testPersona(root) ? withPersonaSession(root, each, { env }) : each(null);
  });
}

/** Lo que actúa sobre el sistema real: con su permiso y de uno en uno. */
async function alone(root, env, act) {
  const plan = await livePlan(root);
  if (!plan) throw failure("LIVE-NOT-CONFIGURED", t("el proyecto no declara cómo se prueba lo publicado (nilo verify:config --command TEXT --url URL)"));
  await requireCommandAuthorization(root, { ...AUTHORIZATION, command: planText(plan), what: t("probar el sistema real"), env, ...ASKED });
  let entered = false;
  try {
    return await withLock(harnessPaths(root).locks, "live-run", () => { entered = true; return act(plan); }, { timeoutMs: 0 });
  } catch (error) {
    if (entered || error.code !== "LOCK-BUSY") throw error;
    throw failure("LIVE-RUNNING", t("el sistema publicado ya se está probando; espera a que termine"));
  }
}

async function attempt(root, plan, env) {
  const at = new Date().toISOString();
  // Lo que se prueba es lo publicado ahora: si algo se publica mientras tanto, espera su propio recorrido.
  const targets = liveTargets(await readDeployState(root));
  const folder = await evidenceFolder(root, at);
  let result;
  try {
    result = await testPersona(root) ? await withPersonaSession(root, (session) => walkThrough(root, plan, { env, folder, session, at }), { env }) : await walkThrough(root, plan, { env, folder, session: null, at });
  } catch (error) {
    if (!/^PERSONA-SESSION/.test(error.code ?? "")) { await rm(folder, { recursive: true, force: true }); throw error; }
    // Sin sesión no hay recorrido, y eso también es un resultado: quien publica tiene que verlo.
    result = { exit_code: -1, output: error.message, files: [] };
  }
  const passed = result.exit_code === 0;
  const entry = { at, passed, base_url: plan.base_url, ...result, evidence: shown(root, folder) };
  for (const block of targets) await appendBlockEntry(root, block, { kind: "live", ...entry });
  await recordLive(root, { ...entry, blocks: targets });
  if (passed) await withdrawSkips(root);
  return { status: passed ? "PASS" : "FAIL", blocks: targets, ...entry, ...(passed ? {} : { next: t("corrige la causa y publica de nuevo; si el fallo es del propio recorrido, corrígelo y repite nilo verify:live") }) };
}
