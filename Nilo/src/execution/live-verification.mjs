import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { minimumFreeMemory } from "#agents/admission";
import { appendBlockEntry } from "#work/block-record";
import { PROJECT_GATE } from "#work/human-gate";
import { redactSecrets } from "#execution/code-run";
import { machineDockerEnvironment } from "#execution/docker-access";
import { commandTimeoutMinutes } from "#execution/execution";
import { liveTargets, readDeployState, recordLive, runShell } from "#execution/deploy";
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

const ASKED = { header: "Probar", question: "¿Autorizas que, después de cada publicación, Nilo pruebe tu sistema real como un usuario, con la prueba que tiene configurada este proyecto?" };
const KEEP = 5;
const OUTPUT_TAIL = 4_000;
/** Más grande no se mira por dentro: no se guarda. */
const FILE_MAX = 64 * 1024 * 1024;

/** `nilo verify:config [--command TEXT] [--url URL]`: sin opciones, el recorrido y su permiso; con ellas, lo cambia y lo pregunta. */
export async function configureLive({ project = ".", command, url } = {}) {
  const root = await resolveProject(project);
  const current = await livePlan(root);
  if (command === undefined && url === undefined) return { live_verification: current, authorization: await authorizationOf(root, current), persona: (await testPersona(root))?.label ?? null, last: (await readDeployState(root)).live ?? null };
  const plan = checkedPlan({ command: command ?? current?.command, base_url: url ?? current?.base_url });
  if (redactSecrets(plan.command) !== plan.command) throw failure("LIVE-SECRET-WRITTEN", "la orden lleva una clave escrita y la leería cualquier agente: la cuenta de prueba va en nilo persona:config");
  if ((await authorizationOf(root, plan)).status === "unasked") await askCommandAuthorization(root, { scope: AUTHORIZATION.scope, command: planText(plan), ...ASKED });
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  await writeJsonAtomic(file, { ...config, live_verification: { ...plan, authorized_by: carriedAuthorization(config, AUTHORIZATION.configPath, planText(plan)) } });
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
      if (!entry.isFile()) { await drop("no es un fichero"); continue; }
      if ((await stat(path)).size > FILE_MAX) { await drop("pesa demasiado"); continue; }
      const bytes = await readFile(path);
      if (cover && PACKED.some((start) => start.every((byte, index) => bytes[index] === byte))) { await drop("va comprimido y podría llevar la sesión de prueba"); continue; }
      if (cover?.within(bytes)) {
        if (bytes.subarray(0, 8_000).includes(0)) { await drop("llevaba la sesión de prueba"); continue; }
        await writeFile(path, cover.hide(bytes.toString("utf8")));
      }
      files.push(name);
    }
  };
  await walk("");
  return { files, removed };
}

/** Una carpeta por recorrido; se guardan los últimos. */
async function evidenceFolder(root, at) {
  const parent = join(harnessPaths(root).runtime, "live");
  const folder = join(parent, at.replaceAll(/[:.]/g, "-"));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of (await readdir(parent)).sort().slice(0, -KEEP)) await rm(join(parent, name), { recursive: true, force: true });
  return folder;
}

/** Corre el recorrido una vez. `session` es la de la cuenta de prueba, o null si el proyecto no declara ninguna. */
async function walkThrough(root, plan, { env, folder, session }) {
  const hide = session?.hide ?? redactSecrets;
  const result = await runShell(plan.command, { cwd: root, timeoutMs: await commandTimeoutMinutes(root) * 60_000, heavy: { root, minimum: await minimumFreeMemory(root) },
    env: { ...machineDockerEnvironment(env), NILO_LIVE_URL: plan.base_url, NILO_LIVE_EVIDENCE: folder, ...(session ? { [PERSONA_ENV]: session.file } : {}) } });
  const evidence = await cleanEvidence(folder, session);
  const output = hide(result.output ?? "");
  const saved = await open(join(folder, "salida.txt"), "w");
  try { await saved.writeFile(output); } finally { await saved.close(); }
  return { exit_code: result.exit_code, output: output.slice(-OUTPUT_TAIL), files: [...new Set([...evidence.files, "salida.txt"])], ...(evidence.removed.length ? { removed: evidence.removed } : {}) };
}

/** `nilo verify:live`: recorre lo publicado y guarda el resultado en los bloques que lo esperaban, o en los últimos publicados. */
export async function verifyLive({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  const plan = await livePlan(root);
  if (!plan) throw failure("LIVE-NOT-CONFIGURED", "el proyecto no declara cómo se prueba lo publicado (nilo verify:config --command TEXT --url URL)");
  await requireCommandAuthorization(root, { ...AUTHORIZATION, command: planText(plan), what: "probar el sistema real", env, ...ASKED });
  let entered = false;
  try {
    return await withLock(harnessPaths(root).locks, "live-run", () => { entered = true; return attempt(root, plan, env); }, { timeoutMs: 0 });
  } catch (error) {
    if (entered || error.code !== "LOCK-BUSY") throw error;
    throw failure("LIVE-RUNNING", "el sistema publicado ya se está probando; espera a que termine");
  }
}

async function attempt(root, plan, env) {
  const at = new Date().toISOString();
  // Lo que se prueba es lo publicado ahora: si algo se publica mientras tanto, espera su propio recorrido.
  const targets = liveTargets(await readDeployState(root));
  const folder = await evidenceFolder(root, at);
  let result;
  try {
    result = await testPersona(root) ? await withPersonaSession(root, (session) => walkThrough(root, plan, { env, folder, session }), { env }) : await walkThrough(root, plan, { env, folder, session: null });
  } catch (error) {
    if (!/^PERSONA-SESSION/.test(error.code ?? "")) { await rm(folder, { recursive: true, force: true }); throw error; }
    // Sin sesión no hay recorrido, y eso también es un resultado: quien publica tiene que verlo.
    result = { exit_code: -1, output: error.message, files: [] };
  }
  const passed = result.exit_code === 0;
  const entry = { at, passed, base_url: plan.base_url, ...result, evidence: folder.slice(root.length + 1).replaceAll("\\", "/") };
  for (const block of targets) await appendBlockEntry(root, block, { kind: "live", ...entry });
  await recordLive(root, { ...entry, blocks: targets });
  return { status: passed ? "PASS" : "FAIL", blocks: targets, ...entry, ...(passed ? {} : { next: "corrige la causa y publica de nuevo; si el fallo es del propio recorrido, corrígelo y repite nilo verify:live" }) };
}
