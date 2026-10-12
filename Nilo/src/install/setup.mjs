import { access, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { canonicalJson, sha256 } from "#core/json";
import { publicError } from "#core/errors";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { resolveInstallTarget } from "#core/paths";
import { createBaseSnapshot } from "#core/snapshot";

export const SETUP_CODES = Object.freeze({
  PROJECT_PATH_NOT_FOUND: "PROJECT_PATH_NOT_FOUND",
  SCOPE_INVALID: "SCOPE_INVALID",
  SETUP_INTERACTION_REQUIRED: "SETUP_INTERACTION_REQUIRED",
  HARNESS_CONFIG_INVALID: "HARNESS_CONFIG_INVALID",
  ACTION_NOT_FOUND: "ACTION_NOT_FOUND",
  PLAN_INVALID: "PLAN_INVALID",
  PLAN_EXPIRED: "PLAN_EXPIRED",
  CONSENT_REQUIRED: "CONSENT_REQUIRED",
  INSTALLER_UNAVAILABLE: "INSTALLER_UNAVAILABLE",
  EXTERNAL_EXECUTION_UNAVAILABLE: "EXTERNAL_EXECUTION_UNAVAILABLE",
  TOOL_INSTALL_FAILED: "TOOL_INSTALL_FAILED",
  GITHUB_AUTH_CANCELLED: "GITHUB_AUTH_CANCELLED",
  GITHUB_AUTH_FAILED: "GITHUB_AUTH_FAILED",
  GLOBAL_PREFIX_NOT_WRITABLE: "GLOBAL_PREFIX_NOT_WRITABLE",
});

const TOOL_COMMANDS = Object.freeze({
  node: ["node", ["--version"]], docker: ["docker", ["--version"]], gh: ["gh", ["--version"]],
  winget: ["winget", ["--version"]], choco: ["choco", ["--version"]],
});
const VALID_SCOPES = new Set(["local", "global"]);
const VALID_ACTIONS = new Set(["adopt-local-harness", "install-global-launcher", "install-node", "install-docker", "install-gh", "github-auth"]);

async function exists(path) { try { await access(path, constants.F_OK); return true; } catch { return false; } }

// No shell and no inherited user environment: detectors only need a tiny PATH.
export function safeEnvironment(platform = process.platform, env = process.env) {
  const keys = platform === "win32" ? ["SystemRoot", "WINDIR", "PATH", "PATHEXT"] : ["PATH"];
  return Object.fromEntries(keys.filter((key) => typeof env[key] === "string").map((key) => [key, env[key]]));
}

export function fixedCommandRunner(executable, args, { platform = process.platform, env = process.env } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: safeEnvironment(platform, env) });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { if (stdout.length < 128) stdout += String(chunk).slice(0, 128 - stdout.length); });
    child.once("error", () => resolveRun({ available: false }));
    child.once("exit", (code) => resolveRun({ available: code === 0, version: /^v?\d+(?:\.\d+){0,2}/.exec(stdout.trim())?.[0] ?? null }));
  });
}

async function detectTool(id, runner) {
  const [executable, args] = TOOL_COMMANDS[id];
  const result = await runner(executable, args);
  return { state: result?.available ? "available" : "missing", version: result?.version ?? null };
}

function nodeState(tool) {
  if (tool.state !== "available") return "missing";
  const match = /^v?(\d+)/.exec(tool.version ?? "");
  return match && Number(match[1]) >= 20 ? "available" : "unsupported";
}

function installerIds(platform, detected) {
  if (platform === "win32") return ["winget", "choco"].filter((id) => detected[id]?.state === "available");
  // A package manager is deliberately not probed by guessing common commands.
  return [];
}

export async function inspectSetupEnvironment({ project = ".", requestedScope = null, prefix = null, platform = process.platform, runner = fixedCommandRunner } = {}) {
  const root = resolve(project);
  const projectExists = await exists(root);
  let harness = "absent";
  if (projectExists && await exists(join(root, ".Nilo", "config.json"))) {
    try { JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8")); harness = "present"; }
    catch { harness = "invalid"; }
  }
  const [nodeRaw, dockerRaw, ghRaw, winget, choco] = await Promise.all(["node", "docker", "gh", "winget", "choco"].map((id) => detectTool(id, runner)));
  let authenticated = "unknown";
  // Auth status is intentionally not run: it can trigger provider behavior and
  // is not necessary to offer an opt-in official auth action.
  if (ghRaw.state !== "available") authenticated = "no";
  const detected = { winget, choco };
  let globalPrefix = "not_requested";
  if (prefix) {
    try { await access(resolve(prefix), constants.W_OK); globalPrefix = "writable"; }
    catch { globalPrefix = "unwritable"; }
  }
  return {
    schema_version: "1.0.0", kind: "setup-assessment", root_fingerprint: sha256(root),
    project: { exists: projectExists, Nilo: harness }, platform: ["win32", "darwin", "linux"].includes(platform) ? platform : "other",
    requested_scope: requestedScope ?? null,
    tools: {
      node: { state: nodeState(nodeRaw), version: nodeRaw.version },
      docker: { state: dockerRaw.state === "available" ? "available" : "missing", version: dockerRaw.version },
      gh: { state: ghRaw.state === "available" ? "available" : "missing", authenticated },
    },
    installers: ["winget", "choco"].map((id) => ({ id, state: detected[id].state === "available" ? "available" : "missing" })),
    warnings: projectExists ? [] : [SETUP_CODES.PROJECT_PATH_NOT_FOUND],
    installer_ids: installerIds(platform, detected),
    global_prefix: globalPrefix,
  };
}

function planBody(plan) { const { integrity, ...body } = plan; return body; }
function action(id, category, summary, preconditions = [], rollback = "none") { return { id, category, required: false, default: "skip", summary, preconditions, rollback }; }

export function buildSetupPlan(assessment, { scope = assessment.requested_scope, prefix = null, now = new Date(), ttlMs = 15 * 60 * 1000 } = {}) {
  if (!VALID_SCOPES.has(scope)) throw publicError(SETUP_CODES.SCOPE_INVALID);
  if (!assessment?.project?.exists && scope === "local") throw publicError(SETUP_CODES.PROJECT_PATH_NOT_FOUND);
  if (assessment.project.Nilo === "invalid") throw publicError(SETUP_CODES.HARNESS_CONFIG_INVALID);
  const actions = [];
  if (scope === "local") actions.push(action("adopt-local-harness", "project-write", "Crear únicamente archivos de Harness ausentes; los existentes se preservan.", [], "manifested-files-only"));
  if (scope === "global") {
    if (!prefix || !String(prefix).trim()) throw publicError(SETUP_CODES.GLOBAL_PREFIX_NOT_WRITABLE);
    if (assessment.global_prefix !== "writable") throw publicError(SETUP_CODES.GLOBAL_PREFIX_NOT_WRITABLE);
    actions.push(action("install-global-launcher", "project-write", "Crear un launcher de Harness en el prefijo explícito; no cambia PATH ni perfiles.", ["GLOBAL_PREFIX_WRITABLE"], "manifested-files-only"));
  }
  const installer = assessment.installer_ids?.[0];
  for (const tool of ["node", "docker", "gh"]) {
    if (assessment.tools[tool]?.state === "available") continue;
    if (installer) actions.push(action(`install-${tool}`, "tool-install", `Preparar instalación gobernada de ${tool} mediante ${installer}; requiere aprobación exacta separada.`, ["EXTERNAL_EXECUTION_APPROVAL"], "tool-managed"));
  }
  if (assessment.tools.gh?.state === "available" && assessment.tools.gh.authenticated !== "yes") {
    actions.push(action("github-auth", "github-auth", "Iniciar, sólo tras aprobación gobernada, el flujo oficial de GitHub CLI. No se pide ni guarda token.", ["EXTERNAL_EXECUTION_APPROVAL"], "none"));
  }
  const plan = {
    schema_version: "1.0.0", kind: "setup-plan", plan_id: randomUUID(), created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlMs).toISOString(), root_fingerprint: assessment.root_fingerprint,
    scope, prefix: scope === "global" ? resolve(prefix) : null, actions, next_step: "explicit-confirmation-required",
  };
  return { ...plan, integrity: sha256(canonicalJson(plan)) };
}

function verifyPlan(plan, project) {
  if (!plan || plan.kind !== "setup-plan" || plan.schema_version !== "1.0.0" || !Array.isArray(plan.actions)) throw publicError(SETUP_CODES.PLAN_INVALID);
  if (sha256(canonicalJson(planBody(plan))) !== plan.integrity) throw publicError(SETUP_CODES.PLAN_INVALID);
  if (!Number.isFinite(Date.parse(plan.expires_at)) || Date.parse(plan.expires_at) <= Date.now()) throw publicError(SETUP_CODES.PLAN_EXPIRED);
  if (plan.root_fingerprint !== sha256(resolve(project))) throw publicError(SETUP_CODES.PLAN_INVALID);
  if (!VALID_SCOPES.has(plan.scope) || plan.actions.some((entry) => !VALID_ACTIONS.has(entry.id))) throw publicError(SETUP_CODES.PLAN_INVALID);
}

async function globalPrefixWritable(prefix) {
  try { await access(prefix, constants.W_OK); return true; } catch { return false; }
}

async function applyLocal(project) {
  const { scm } = await resolveInstallTarget(project);
  const installPlan = await buildInstallPlan({ project, scm });
  const created = [];
  try {
    for (const entry of installPlan.actions) {
      if (entry.action !== "create") continue;
      const result = await applyInstallPlan({ ...installPlan, actions: [entry] }, { baseline: false });
      if (result.created.length) created.push(entry.path);
    }
    if (scm === "none") await createBaseSnapshot(installPlan.root);
  } catch {
    await Promise.all([...created].reverse().map((path) => rm(path, { force: true })));
    return { status: "failed", code: SETUP_CODES.TOOL_INSTALL_FAILED, created: [] };
  }
  return { status: "completed", created: created.map((path) => path.replace(`${resolve(project)}${process.platform === "win32" ? "\\" : "/"}`, "").replaceAll("\\", "/")) };
}

async function applyGlobal(plan) {
  if (!(await globalPrefixWritable(plan.prefix))) return { status: "failed", code: SETUP_CODES.GLOBAL_PREFIX_NOT_WRITABLE, created: [] };
  const target = join(plan.prefix, "nilo.mjs");
  if (await exists(target)) return { status: "skipped", code: "LAUNCHER_PRESERVED", created: [] };
  // No shell launcher: an explicit Node entrypoint, without PATH/profile edits.
  const source = new URL("../../bin/nilo.mjs", import.meta.url).href;
  try { await writeFile(target, `#!/usr/bin/env node\nimport ${JSON.stringify(source)};\n`, { encoding: "utf8", flag: "wx" }); return { status: "completed", created: [basename(target)] }; }
  catch { return { status: "failed", code: SETUP_CODES.GLOBAL_PREFIX_NOT_WRITABLE, created: [] }; }
}

export async function applySetupAction({ plan, project = ".", actionId, apply = false } = {}) {
  if (!apply) throw publicError(SETUP_CODES.CONSENT_REQUIRED);
  verifyPlan(plan, project);
  const entry = plan.actions.find((candidate) => candidate.id === actionId);
  if (!entry) throw publicError(SETUP_CODES.ACTION_NOT_FOUND);
  if (entry.id === "adopt-local-harness") return { action_id: actionId, ...(await applyLocal(project)) };
  if (entry.id === "install-global-launcher") return { action_id: actionId, ...(await applyGlobal(plan)) };
  // System installs and auth are never invoked by this CLI. A governed execution
  // proposal/approval/run unit must perform an explicitly approved command.
  return { action_id: actionId, status: "skipped", code: SETUP_CODES.EXTERNAL_EXECUTION_UNAVAILABLE, next_steps: ["Revise y apruebe una ejecución gobernada para esta única acción, o sáltela."] };
}

export function setupSummary(plan, assessment) {
  return { assessment, plan, result: { completed: [], skipped: [], cancelled: [], failed: [], next_steps: plan.actions.map((entry) => ({ action_id: entry.id, category: entry.category })) } };
}

export async function runInteractiveSetup({ project = ".", scope, prefix, input = process.stdin, output = process.stdout } = {}) {
  const { createInterface } = await import("node:readline/promises");
  const readline = createInterface({ input, output });
  try {
    const selectedScope = scope ?? (await readline.question("Alcance [local/global/salir] (predeterminado: salir): ")).trim().toLowerCase();
    if (!selectedScope || selectedScope === "salir") return { completed: [], skipped: [], cancelled: ["setup"], failed: [], next_steps: [] };
    const effectivePrefix = selectedScope === "global" && !prefix
      ? await readline.question("Prefijo global explícito: ") : prefix;
    const assessment = await inspectSetupEnvironment({ project, requestedScope: selectedScope, prefix: effectivePrefix });
    const plan = buildSetupPlan(assessment, { scope: selectedScope, prefix: effectivePrefix });
    const result = { completed: [], skipped: [], cancelled: [], failed: [], next_steps: [] };
    for (const entry of plan.actions) {
      const answer = (await readline.question(`${entry.summary}\nAplicar/instalar, saltar o salir [saltar]: `)).trim().toLowerCase();
      if (!answer || answer === "saltar") { result.skipped.push(entry.id); continue; }
      if (answer === "salir") { result.cancelled.push(entry.id); break; }
      if (answer !== "aplicar" && answer !== "instalar") { result.skipped.push(entry.id); continue; }
      const applied = await applySetupAction({ plan, project, actionId: entry.id, apply: true });
      result[applied.status === "completed" ? "completed" : applied.status === "failed" ? "failed" : "skipped"].push({ action_id: entry.id, code: applied.code ?? null });
    }
    result.next_steps = plan.actions.filter((entry) => !result.completed.some((item) => item.action_id === entry.id)).map((entry) => ({ action_id: entry.id, category: entry.category }));
    return result;
  } finally { readline.close(); }
}
