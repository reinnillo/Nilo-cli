import { readFile, rm } from "node:fs/promises";
import { sha256, writeTextAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, underRoot } from "#core/paths";
import { agentRuns } from "#core/language";
import { t } from "#core/texts";
import { installedProjects } from "#autonomy/installed-projects";
import { releaseTerminals, terminalsReady } from "#autonomy/terminal-profile";
import { instructionBlockHash, instructionBlockRange } from "#install/install";

function withoutInstructionBlock(content) {
  const range = instructionBlockRange(content);
  return range ? content.slice(0, range.start) + content.slice(range.end) : null;
}

export async function planUninstall(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  if (!(await exists(paths.manifest))) throw new Error(t("Falta .Nilo/manifest.json; no se puede demostrar ownership"));
  const manifest = JSON.parse(await readFile(paths.manifest, "utf8"));
  const actions = [];
  for (const entry of manifest.managed ?? []) {
    const path = underRoot(root, entry.path);
    if (!(await exists(path))) actions.push({ path: entry.path, action: "missing" });
    else {
      const content = await readFile(path);
      const mixed = ["AGENTS.md", "CLAUDE.md"].includes(entry.path) && withoutInstructionBlock(content.toString("utf8")) !== null;
      if (mixed && entry.block_sha256 && instructionBlockHash(content) === entry.block_sha256) {
        actions.push({ path: entry.path, action: "remove_block", sha256: sha256(content) });
      } else if (sha256(content) !== entry.sha256) actions.push({ path: entry.path, action: "preserve_modified" });
      else if (mixed) actions.push({ path: entry.path, action: "remove_block", sha256: entry.sha256 });
      else actions.push({ path: entry.path, action: "remove" });
    }
  }
  // El manifest se elimina al final sólo si no hay archivos modificados que dependan de su evidencia.
  actions.push({ path: ".Nilo/manifest.json", action: actions.some((entry) => entry.action === "preserve_modified") ? "preserve_manifest" : "remove_last" });
  return { root, actions };
}

/**
 * Con el último proyecto de la máquina se va también la línea de las terminales (AC1, 1.8.1). El perfil es del
 * propietario: si desinstala un agente, sólo le dice la orden.
 */
async function leaveMachine(env) {
  if ((await installedProjects({ env })).length) return {};
  if (agentRuns(env)) return (await terminalsReady({ env })).some((entry) => entry.ready) ? { terminals: { command: "nilo account:use --off" } } : {};
  const released = await releaseTerminals({ env });
  return released.removed.length || released.kept.length ? { terminals: released } : {};
}

export async function uninstallGenerated({ project = ".", apply = false, env = process.env } = {}) {
  const plan = await planUninstall(project);
  if (!apply) return { applied: false, ...plan };
  const removed = [];
  const preserved = [];
  for (const action of plan.actions) {
    if (action.action === "remove") {
      await rm(underRoot(plan.root, action.path), { force: true });
      removed.push(action.path);
    } else if (action.action === "remove_block") {
      const path = underRoot(plan.root, action.path);
      const content = await readFile(path, "utf8");
      const remaining = withoutInstructionBlock(content);
      if (sha256(content) !== action.sha256 || remaining === null) throw new Error(t`${action.path} cambió durante uninstall; se conserva`);
      await writeTextAtomic(path, remaining);
      preserved.push(action.path);
    } else if (action.action.startsWith("preserve")) {
      preserved.push(action.path);
    }
  }
  const manifestAction = plan.actions.at(-1);
  if (manifestAction.action === "remove_last") {
    await rm(harnessPaths(plan.root).manifest, { force: true });
    removed.push(manifestAction.path);
  }
  return { applied: true, root: plan.root, removed, preserved, ...await leaveMachine(env) };
}
