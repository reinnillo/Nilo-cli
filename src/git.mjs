import { execFileSync } from "node:child_process";

export function git(root, args, { optional = false } = {}) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trimEnd();
  } catch (error) {
    if (optional) return null;
    const detail = error?.stderr?.toString().trim() || error.message;
    throw new Error(`git ${args.join(" ")} fallo: ${detail}`);
  }
}

export function candidate(root, head = "HEAD") {
  const commit = git(root, ["rev-parse", "--verify", head]);
  const tree = git(root, ["rev-parse", `${commit}^{tree}`]);
  return { commit_sha: commit, tree_sha: tree };
}

export function changedPaths(root, base, head = "HEAD") {
  const output = git(root, ["diff", "--name-status", "--find-renames", base, head]);
  if (!output) return [];
  return output.split(/\r?\n/).map((line) => {
    const parts = line.split("\t");
    const status = parts[0];
    const path = parts.at(-1).replaceAll("\\", "/");
    return { status, path };
  });
}

export function isClean(root) {
  return git(root, ["status", "--porcelain"]) === "";
}

export function dirtyPaths(root) {
  const output = git(root, ["status", "--porcelain"]);
  if (!output) return [];
  return output.split(/\r?\n/).map((line) => line.slice(3).replace(/^.* -> /, "").replaceAll("\\", "/"));
}
