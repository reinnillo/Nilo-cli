import { execFileSync } from "node:child_process";

/** Hace de `root` un repositorio git con un primer commit en `main`: lo que un proyecto con scm git es de verdad. */
export function initRepository(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Prueba");
  git("config", "user.email", "prueba@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("commit", "-q", "--allow-empty", "-m", "inicio");
  return git;
}
