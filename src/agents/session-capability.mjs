import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { codexHome } from "#agents/codex-rollout";
import { tomlTables } from "#agents/codex-config";
import { readJson, writeJsonAtomic } from "#core/json";
import { t } from "#core/texts";
import { claudeSettings } from "#agents/native-memory";
import { EXTERNAL_ENV } from "#agents/roles";

/**
 * Si una sesión puede crear subagentes, y cómo se sabe. Que haya un adaptador no prueba que el host exponga la herramienta
 * (C2, 21.0.0): quien lo comprobó lo declara (`session:capability`). Una sesión que abrió el hook de Claude Code (EN5, 1.8.4) o
 * el de Codex (CD2, 1.8.6) corre en un programa que la trae salvo que su configuración la quite: nace pudiendo delegar, y consta
 * que es por el programa (`assumed_available`) y no porque alguien lo mirara. El primer agente que arranca lo confirma.
 */

/** ¿Se puede delegar con ella? Lo que se supone del programa vale igual que lo declarado. */
export const canDelegate = (capability) => ["reported_available", "assumed_available"].includes(capability?.state) && Boolean(capability.runtime);

/** Lo que nadie declaró ni confirmó: se vuelve a mirar cada vez que el hook abre la sesión. */
const UNCONFIRMED = ["not_observed", "host_program", "host_settings"];

/** Una regla que niega la herramienta entera; una de un solo tipo de agente no la quita. */
const DENIES_AGENTS = /^(?:Agent|Task)(?:\(\*?\))?$/;

/** Con qué se quitan en Codex las herramientas de crear agentes, o null si las trae: la de proyecto manda sobre la del usuario. */
async function codexWithoutAgents(root, env) {
  const effective = {};
  for (const path of [join(codexHome(env), "config.toml"), join(root, ".codex", "config.toml")]) {
    const text = await readFile(path, "utf8").catch(() => null);
    for (const { keys, values } of text === null ? [] : tomlTables(text)) {
      const table = keys.join(".");
      if (table === "features") for (const name of ["multi_agent", "multi_agent_v2"]) if (typeof values[name] === "boolean") effective[name] = values[name];
      if (["agents", "features.multi_agent_v2"].includes(table) && typeof values.enabled === "boolean") effective[table === "agents" ? table : "multi_agent_v2"] = values.enabled;
    }
  }
  // La segunda versión de la herramienta, encendida, manda sobre las otras dos claves.
  if (effective.multi_agent_v2) return null;
  return effective.agents === false ? "agents.enabled = false" : effective.multi_agent === false ? "features.multi_agent = false" : null;
}

/** Lo que se sabe al abrir la sesión de `host` por su hook, o null si no se sabe nada nuevo. */
export async function hostCapability(root, { host, current = null, env = process.env }) {
  if (!["claude", "codex"].includes(host) || env[EXTERNAL_ENV] || (current && !UNCONFIRMED.includes(current.source))) return null;
  if (host === "codex") {
    const off = await codexWithoutAgents(root, env);
    return off ? { state: "unavailable", runtime: null, evidence: [t`la configuración de Codex quita la herramienta de crear agentes (${off})`], source: "host_settings" }
      : { state: "assumed_available", runtime: "collaboration", evidence: [], source: "host_program" };
  }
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
