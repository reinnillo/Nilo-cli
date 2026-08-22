import { readFile, rm } from "node:fs/promises";
import { sha256 } from "./json.mjs";
import { exists, harnessPaths, resolveProject, underRoot } from "./paths.mjs";

export async function planUninstall(project = ".") {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  if (!(await exists(paths.manifest))) throw new Error("Falta .harness/manifest.json; no se puede demostrar ownership");
  const manifest = JSON.parse(await readFile(paths.manifest, "utf8"));
  const actions = [];
  for (const entry of manifest.managed ?? []) {
    const path = underRoot(root, entry.path);
    if (!(await exists(path))) actions.push({ path: entry.path, action: "missing" });
    else if (sha256(await readFile(path)) === entry.sha256) actions.push({ path: entry.path, action: "remove" });
    else actions.push({ path: entry.path, action: "preserve_modified" });
  }
  // El manifest se elimina al final sólo si no hay archivos modificados que dependan de su evidencia.
  actions.push({ path: ".harness/manifest.json", action: actions.some((entry) => entry.action === "preserve_modified") ? "preserve_manifest" : "remove_last" });
  return { root, actions };
}

export async function uninstallGenerated({ project = ".", apply = false } = {}) {
  const plan = await planUninstall(project);
  if (!apply) return { applied: false, ...plan };
  const removed = [];
  const preserved = [];
  for (const action of plan.actions) {
    if (action.action === "remove") {
      await rm(underRoot(plan.root, action.path), { force: true });
      removed.push(action.path);
    } else if (action.action.startsWith("preserve")) {
      preserved.push(action.path);
    }
  }
  const manifestAction = plan.actions.at(-1);
  if (manifestAction.action === "remove_last") {
    await rm(harnessPaths(plan.root).manifest, { force: true });
    removed.push(manifestAction.path);
  }
  return { applied: true, root: plan.root, removed, preserved };
}
