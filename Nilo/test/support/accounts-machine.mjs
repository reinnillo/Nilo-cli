import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { syncAgentIntegration } from "#agents/hooks";
import { providerStatePath } from "#agents/external-providers";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";

/** Una máquina con varias cuentas, para las pruebas de a cuál va cada agente (MC6, 1.7.3; CU2, 1.7.4). */
export const UNTIL = "2099-01-01T00:00:00.000Z";
/** Lo que se vio de una cuenta la última vez que se miró su CLI. */
export const seen = (root, provider, account, state = {}) => writeJsonAtomic(providerStatePath(root, provider, account), { provider, account, pause: null, installed: true, version: "9.9.9",
  logged_in: true, confinement: { read: "enforced", write: "instructed" }, hooks: "trusted", hooks_last_confirmed: "trusted", observed_at: new Date().toISOString(), ...state });
export const spend = (root, provider, account, until = UNTIL) => seen(root, provider, account, { pause: { reason: "EXHAUSTED", since: new Date().toISOString(), until } });

/** Un proyecto en una máquina con las cuentas de Claude `names` (la primera, la de la sesión) y una de Codex, todas observadas. */
export async function accountsMachine(t, names = ["a", "b"]) {
  const parent = await mkdtemp(join(tmpdir(), "nilo reparto "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(parent, "proyecto"));
  const root = await resolveProject(join(parent, "proyecto"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Reparto" }));
  await syncAgentIntegration({ project: root, apply: true });
  const previous = Object.fromEntries(["NILO_HOME", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"].map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  Object.assign(process.env, { NILO_HOME: join(parent, "home"), NILO_ACCOUNT_CLAUDE: names[0] });
  delete process.env.NILO_ACCOUNT_CODEX;
  await mkdir(machinePaths().accounts, { recursive: true });
  for (const name of names) {
    await writeFile(accountEnvironmentPath(`claude:${name}`), `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${name}\n`);
    await seen(root, "claude", name);
  }
  await seen(root, "codex", "default");
  return { parent, root };
}
