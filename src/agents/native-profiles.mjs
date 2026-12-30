import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DELEGATE_ROLE_IDS, GENERATED_PROFILE_MARKER, isGeneratedProfile } from "#agents/roles";
import { projectRoleProfile } from "#agents/model-profile";
import { inEveryLanguage, t, toAgent } from "#core/texts";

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

const readText = (path) => readFile(path, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });

export const nativeProfilePath = (root, role) => join(root, ".claude", "agents", `${nativeProfileName(role)}.md`);

/**
 * El perfil que corresponde a cada rol delegable, con el prompt instalado del
 * proyecto. Un rol sin prompt no tiene de dónde sacar su perfil: se dice en
 * `missing_prompts` y no se escribe. Lo repone `nilo upgrade --apply`, y
 * `roles:doctor` lo informa; los hooks de la integración no dependen de él.
 */
async function expectedProfiles(root) {
  const profiles = [];
  const missing = [];
  for (const role of DELEGATE_ROLE_IDS) {
    // Del perfil efectivo del proyecto (P2, 22.5.0): cambiar de perfil los regenera.
    const profile = await projectRoleProfile(root, "claude", role);
    const prompt = await readText(join(root, ".Nilo", "prompts", `${role}.md`));
    if (prompt === null) { missing.push(role); continue; }
    const render = () => [
      "---", `name: ${nativeProfileName(role)}`, toAgent(() => t`description: Rol Nilo ${role}; úsalo sólo para trabajo delegado de este rol.`),
      `model: ${profile.model}`, `effort: ${profile.thinking}`, "---", "",
      GENERATED_PROFILE_MARKER, "", prompt.trimEnd(), "",
    ].join("\n");
    profiles.push({ role, model: profile.model, effort: profile.thinking, path: nativeProfilePath(root, role), content: render(), written: inEveryLanguage(render) });
  }
  return { profiles, missing };
}

/**
 * Qué hay que escribir (`write`: los perfiles generados que faltan o que ya no
 * dicen lo que la matriz y el prompt dicen, en ningún idioma de Nilo), qué es del propietario
 * (`preserved`) y qué rol no tiene prompt del que sacarlo (`missing`).
 */
export async function nativeProfilesPlan(root) {
  const write = [];
  const preserved = [];
  const { profiles, missing } = await expectedProfiles(root);
  for (const entry of profiles) {
    const current = await readText(entry.path);
    if (entry.written.includes(current)) continue;
    if (current !== null && !isGeneratedProfile(current)) { preserved.push(entry); continue; }
    write.push(entry);
  }
  return { write, preserved, missing };
}

export async function syncNativeProfiles(root, { apply = false } = {}) {
  const { write, preserved, missing } = await nativeProfilesPlan(root);
  if (apply && write.length) {
    await mkdir(join(root, ".claude", "agents"), { recursive: true });
    for (const entry of write) await writeFile(entry.path, entry.content, "utf8");
  }
  const relative = (role) => `.claude/agents/${nativeProfileName(role)}.md`;
  return { directory: ".claude/agents", roles: DELEGATE_ROLE_IDS.map(nativeProfileName),
    written: write.map((entry) => relative(entry.role)), preserved: preserved.map((entry) => relative(entry.role)),
    ...(missing.length ? { missing_prompts: missing.map((role) => `.Nilo/prompts/${role}.md`) } : {}) };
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

const frontmatterValue = (frontmatter, key) => frontmatter.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m"))?.[1].replace(/^["']|["']$/g, "") ?? null;

/**
 * El `nilo-<rol>.md` instalado tal como lo verá el host (L2, 22.4.1): su modelo,
 * su esfuerzo y su dueño (`generated` si lleva la marca de Nilo, `owner` si no),
 * o `null` si no está. El lanzamiento se contrasta con esto y no con la matriz:
 * un perfil desfasado o del propietario corre lo que dice su frontmatter. Un
 * frontmatter sin `model` o sin `effort` hereda el de la sesión (`null`).
 */
export async function installedNativeProfile(root, role) {
  const content = await readText(nativeProfilePath(root, role));
  if (content === null) return null;
  const frontmatter = content.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  return { role, owner: isGeneratedProfile(content) ? "generated" : "owner",
    model: frontmatterValue(frontmatter, "model"), effort: frontmatterValue(frontmatter, "effort") };
}
