import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "#core/paths";
import { DELEGATE_ROLE_IDS, GENERATED_PROFILE_MARKER, isGeneratedProfile, providerRoleProfile } from "#agents/roles";

/**
 * Perfiles nativos de subagente de Claude Code (M3, 14.0.0): `.claude/agents/nilo-<rol>.md`.
 *
 * Hasta 13.x eran opt-in (`agents:profiles:sync`): sin ellos el orchestrator
 * lanzaba `general-purpose` con un `launch_contract` que tenía que interpretar,
 * y el esfuerzo del rol quedaba en «advisory» porque el lanzador genérico no lo
 * fijaba. Ahora la integración los instala siempre (en `init` y en `upgrade`),
 * su frontmatter fija el modelo y el esfuerzo del rol, y el lanzamiento sólo
 * pasa `model` y `effort` cuando la unit cambia el tier.
 *
 * Un fichero sin la marca de generado es del propietario: se conserva y se
 * informa, nunca se pisa. Codex no tiene perfiles nativos.
 */
export const nativeProfileName = (role) => `nilo-${role}`;

export const nativeProfilePath = (root, role) => join(root, ".claude", "agents", `${nativeProfileName(role)}.md`);

/** El perfil que corresponde a cada rol delegable, con el prompt instalado del proyecto. */
async function expectedProfiles(root) {
  const profiles = [];
  for (const role of DELEGATE_ROLE_IDS) {
    const profile = providerRoleProfile("claude", role);
    const prompt = await readFile(join(root, ".Nilo", "prompts", `${role}.md`), "utf8");
    const content = [
      "---", `name: ${nativeProfileName(role)}`, `description: Rol Nilo ${role}; úsalo sólo para trabajo delegado de este rol.`,
      `model: ${profile.model}`, `effort: ${profile.thinking}`, "---", "",
      GENERATED_PROFILE_MARKER, "", prompt.trimEnd(), "",
    ].join("\n");
    profiles.push({ role, model: profile.model, effort: profile.thinking, path: nativeProfilePath(root, role), content });
  }
  return profiles;
}

const readText = (path) => readFile(path, "utf8").catch(() => null);

/**
 * Qué hay que escribir y qué es del propietario. `stale` lista los perfiles
 * generados que faltan o que ya no dicen lo que la matriz y el prompt dicen.
 */
export async function nativeProfilesPlan(root) {
  const write = [];
  const preserved = [];
  for (const entry of await expectedProfiles(root)) {
    const current = await readText(entry.path);
    if (current === entry.content) continue;
    if (current !== null && !isGeneratedProfile(current)) { preserved.push(entry); continue; }
    write.push(entry);
  }
  return { write, preserved };
}

export async function syncNativeProfiles(root, { apply = false } = {}) {
  const { write, preserved } = await nativeProfilesPlan(root);
  if (apply && write.length) {
    await mkdir(join(root, ".claude", "agents"), { recursive: true });
    for (const entry of write) await writeFile(entry.path, entry.content, "utf8");
  }
  const relative = (role) => `.claude/agents/${nativeProfileName(role)}.md`;
  return { directory: ".claude/agents", roles: DELEGATE_ROLE_IDS.map(nativeProfileName),
    written: write.map((entry) => relative(entry.role)), preserved: preserved.map((entry) => relative(entry.role)) };
}

/** `--remove`: sale todo perfil que generó Nilo, de un rol vigente o retirado; los del propietario se quedan. */
export async function removeNativeProfiles(root, roles) {
  const removed = [];
  for (const role of roles) {
    const path = nativeProfilePath(root, role);
    const current = await readText(path);
    if (current !== null && isGeneratedProfile(current)) { await rm(path, { force: true }); removed.push(role); }
  }
  return removed;
}

/** ¿Tiene el rol su tipo nativo? Lo comprueba `delegation:add` antes de nombrarlo. */
export const hasNativeProfile = (root, role) => exists(nativeProfilePath(root, role));
