import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { t } from "#core/texts";
import { claudeSettings } from "#agents/native-memory";
import { EXTERNAL_ENV } from "#agents/roles";

/**
 * Si una sesión puede crear subagentes, y cómo se sabe. Que haya un adaptador no prueba que el host exponga la herramienta
 * (C2, 21.0.0): en Codex puede estar prohibida, y ahí lo declara quien lo comprobó (`session:capability`). Una sesión que abrió
 * el hook de Claude Code corre en un programa que siempre la trae (EN5, 1.8.4): nace pudiendo delegar, y consta que es por el
 * programa (`assumed_available`) y no porque alguien lo mirara. El primer agente que arranca lo confirma.
 */

/** ¿Se puede delegar con ella? Lo que se supone del programa vale igual que lo declarado. */
export const canDelegate = (capability) => ["reported_available", "assumed_available"].includes(capability?.state) && Boolean(capability.runtime);

/** Lo que nadie declaró ni confirmó: se vuelve a mirar cada vez que el hook abre la sesión. */
const UNCONFIRMED = ["not_observed", "host_program", "host_settings"];

/** Una regla que niega la herramienta entera; una de un solo tipo de agente no la quita. */
const DENIES_AGENTS = /^(?:Agent|Task)(?:\(\*?\))?$/;

/** Lo que se sabe al abrir la sesión de `host` por su hook, o null si no se sabe nada nuevo. */
export async function hostCapability(root, { host, current = null, env = process.env }) {
  if (host !== "claude" || env[EXTERNAL_ENV] || (current && !UNCONFIRMED.includes(current.source))) return null;
  const denied = (await claudeSettings(root, env)).some((document) => document?.permissions?.deny?.some?.((rule) => DENIES_AGENTS.test(rule)));
  return denied ? { state: "unavailable", runtime: null, evidence: [t("los ajustes de Claude Code niegan la herramienta Agent (permissions.deny)")], source: "host_settings" }
    : { state: "assumed_available", runtime: "claude-code", evidence: [], source: "host_program" };
}

/** Con el candado `control`: el agente que arrancó prueba lo que sólo se suponía. */
export async function confirmCapability(sessions, { session_id: sessionId, delegation_id: delegationId }) {
  const path = join(sessions, `${sessionId}.json`);
  const session = await readJson(path).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (session?.subagent_capability?.state !== "assumed_available") return;
  await writeJsonAtomic(path, { ...session, subagent_capability: { ...session.subagent_capability, state: "reported_available", source: "agent_started",
    evidence: [t`arrancó el agente de la delegación ${delegationId}`], reported_at: new Date().toISOString() } });
}
