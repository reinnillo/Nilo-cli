// Sólo para pruebas que simulan un host con delegación y una respuesta de creación.
import { startAgentSession as startSession, declareSubagentCapability, createDelegation as prepare } from "#agents/agents";
import { confirmDelegationLaunch } from "#agents/delegation-store";

export async function startAgentSession(options) {
  const session = await startSession(options);
  const runtime = { claude: "claude-code", codex: "collaboration" }[session.provider];
  if (!runtime || options.withoutSubagents) return session;
  await declareSubagentCapability({ project: options.project, sessionId: session.session_id, state: "reported_available", runtime,
    evidence: ["El host de esta prueba es una simulación"] });
  return session;
}

export async function createDelegation(options) {
  const delegation = await prepare(options);
  return { ...delegation, ...await confirmDelegationLaunch({ project: options.project, sessionId: options.sessionId,
    delegationId: delegation.delegation_id, runtimeAgentId: `simulated-${delegation.delegation_id}` }) };
}
