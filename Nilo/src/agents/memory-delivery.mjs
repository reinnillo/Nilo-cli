import { readdir } from "node:fs/promises";
import { agentPaths, readDirectory, readMemoryContextRecord } from "#agents/delegation-store";

/** Evidencia registrada de mensajes preparados; el anfitrión no confirma su recepción. */
export async function memoryDeliveryEvidence(root) {
  const paths = agentPaths(root);
  const [sessions, delegations, contextFiles] = await Promise.all([
    readDirectory(paths.sessions), readDirectory(paths.delegations),
    readdir(paths.memoryContexts).catch((error) => { if (error.code === "ENOENT") return []; throw error; }),
  ]);
  const providers = ["claude", "codex"];
  const byId = new Map(sessions.map((session) => [session.session_id, session.provider]));
  const contexts = new Set();
  for (const file of contextFiles.filter((name) => name.endsWith(".json"))) {
    const id = file.slice(0, -5);
    if (byId.has(id) && (await readMemoryContextRecord(root, id))?.index_hash) contexts.add(id);
  }
  const primary = providers.map((provider) => ({ provider,
    prepared_sessions: sessions.filter((session) => session.provider === provider && contexts.has(session.session_id)).length,
    received: "unknown" }));
  const combinations = providers.flatMap((host) => providers.map((executor) => ({ host, executor, prepared: 0, dispatch_reported: 0, received: "unknown" })));
  for (const delegation of delegations) {
    if (delegation.memory_delivery?.source !== "launch-prompt" || !delegation.memory_delivery.index_hash) continue;
    const match = combinations.find((item) => item.host === byId.get(delegation.session_id) && item.executor === delegation.executor?.provider);
    if (!match) continue;
    match.prepared += 1;
    if (delegation.launch_evidence) match.dispatch_reported += 1;
  }
  return { primary, combinations };
}
