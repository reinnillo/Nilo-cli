import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { machineIdentity } from "#autonomy/identity";

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Dos máquinas simuladas en la misma prueba (22.0.0): dos NILO_HOME, un
 * proyecto de Nilo en cada una si se piden, y un remoto Git desnudo en un
 * directorio temporal como hub.
 */
export async function twoMachines(t, { projects = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo hub "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const remote = join(directory, "hub.git");
  await mkdir(remote);
  git(remote, "init", "-q", "--bare", "-b", "main");
  const a = { NILO_HOME: join(directory, "maquina-a") };
  const b = { NILO_HOME: join(directory, "maquina-b") };
  const idA = (await machineIdentity(a, { host: "servidor-a" })).machine_id;
  const idB = (await machineIdentity(b, { host: "servidor-b" })).machine_id;
  const machines = { directory, remote, a, b, idA, idB };
  if (!projects) return machines;
  machines.projectA = await installedProject(join(directory, "itresolve"), "ITResolve", "Mesa de ayuda de ITResolve: tickets, clientes y técnicos.");
  machines.projectB = await installedProject(join(directory, "tactical"), "Tactical", "Monitoreo de equipos con TacticalRMM.");
  return machines;
}

export async function installedProject(path, name, purpose) {
  await mkdir(path, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: path, name }));
  const root = await resolveProject(path);
  await writeFile(join(root, "README.md"), `# ${name}\n\n${purpose}\n`);
  return root;
}
