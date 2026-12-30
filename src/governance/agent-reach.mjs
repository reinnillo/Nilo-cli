import { constants, existsSync, readFileSync, readdirSync, accessSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { systemRun } from "#core/system";
import { t } from "#core/texts";
import { credentialIn } from "#core/untrusted-text";
import { isSecretFile } from "#governance/delicate-actions";

/**
 * Hasta dónde llega un agente en este equipo (PX1, 1.8.0): lo que puede la cuenta con
 * que corre, que es el límite de verdad. Las reglas de Nilo evitan un descuido; quitar
 * alcance sólo lo hace el propietario, y aquí va cómo. Sólo mira si algo existe: nunca
 * enseña una clave, y no pregunta nada a la red.
 */

const names = (folder) => { try { return readdirSync(folder); } catch { return []; } };
const has = (path, pattern) => { try { return pattern.test(readFileSync(path, "utf8")); } catch { return false; } };
const canWrite = (path) => { try { accessSync(path, constants.W_OK); return true; } catch { return false; } };

function administers({ platform, run }) {
  if (platform === "win32") {
    // Sólo una consola de administrador puede abrir esa carpeta.
    return names(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "config")).length ? t("abrió su terminal como administrador") : null;
  }
  if (process.getuid?.() === 0) return t("corre como root");
  return run("sudo", ["-n", "true"], { timeout: 5_000 }).code === 0 ? t("puede usar sudo sin contraseña") : null;
}

function docker({ platform, home }) {
  if (platform === "win32") return names("\\\\.\\pipe\\").includes("docker_engine");
  return ["/var/run/docker.sock", join(home, ".docker", "run", "docker.sock")].some(canWrite);
}

/** Lo que alcanza la cuenta, cada cosa con lo que se puede hacer con ella y cómo quitarla. */
export function agentReach(root, { env = process.env, platform = process.platform, run = systemRun, home = env.HOME || env.USERPROFILE || homedir() } = {}) {
  const found = [];
  const admin = administers({ platform, run });
  if (admin) found.push({ what: t("administrar el equipo"), how: admin, remedy: platform === "win32" ? t("abre tu agente en una terminal normal") : t("corre tus agentes con un usuario sin sudo, o quítale NOPASSWD") });
  if (docker({ platform, home })) found.push({ what: t("usar Docker, que da acceso a todos los contenedores y a los ficheros del equipo"), how: t("su cuenta llega al motor de Docker"), remedy: t("corre tus agentes con un usuario fuera del grupo docker") });
  if (env.NPM_TOKEN || env.NODE_AUTH_TOKEN || [join(home, ".npmrc"), join(root, ".npmrc")].some((path) => has(path, /_authToken\s*=\s*\S/))) found.push({ what: t("publicar en npm"), how: t("hay una sesión de npm guardada"), remedy: t("npm logout, y entra sólo para publicar") });
  const hosts = platform === "win32" ? join(env.APPDATA ?? join(home, "AppData", "Roaming"), "GitHub CLI", "hosts.yml") : join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "gh", "hosts.yml");
  if (env.GH_TOKEN || env.GITHUB_TOKEN || has(hosts, /^\S+:/m)) found.push({ what: t("usar tu cuenta de GitHub"), how: t("gh tiene una sesión"), remedy: t("gh auth logout, o entra con un token que sólo alcance los repositorios de este trabajo") });
  const keys = names(join(home, ".ssh")).filter((name) => /^id_/.test(name) && !name.endsWith(".pub"));
  if (keys.length) found.push({ what: t("entrar en otras máquinas con tus llaves"), how: t`${keys.length} en ~/.ssh`, remedy: t("ponles contraseña, o corre tus agentes con otro usuario") });
  const secrets = [...names(root), ...names(join(root, "config")).map((name) => `config/${name}`)].filter((name) => isSecretFile(name) && existsSync(join(root, name)) && credentialIn(root, name));
  if (secrets.length) found.push({ what: t("leer claves de producción"), how: secrets.slice(0, 5).join(", "), remedy: t("guárdalas fuera del proyecto, donde sólo las lea quien despliega") });
  return found;
}
