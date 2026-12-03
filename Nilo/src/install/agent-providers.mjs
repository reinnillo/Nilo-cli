/**
 * Una sola definición por proveedor de agente para la instalación guiada: qué se
 * instala (su CLI y su paquete oficial de npm), cómo se detecta y se comprueba su sesión, dónde está la guía
 * oficial para instalar eso mismo y con qué orden se abre con la primera petición.
 * La guía apunta a la instalación del CLI que se comprueba, no a otra aplicación.
 */
export const AGENT_PROVIDERS = Object.freeze({
  claude: Object.freeze({
    id: "claude",
    label: "Claude Code",
    command: "claude",
    // Su postinstall descarga el binario nativo: se instala con sus scripts, como indica su guía.
    npmPackage: "@anthropic-ai/claude-code",
    sessionArgs: Object.freeze(["auth", "status"]),
    guide: "https://code.claude.com/docs/en/setup",
  }),
  codex: Object.freeze({
    id: "codex",
    label: "Codex",
    command: "codex",
    npmPackage: "@openai/codex",
    sessionArgs: Object.freeze(["login", "status"]),
    guide: "https://developers.openai.com/codex/cli",
  }),
});

export const FIRST_REQUEST = "Explora este proyecto con Nilo. Revisa su estructura y prepara el informe de exploración inicial antes de proponer cambios.";

export function agentProvider(id) {
  if (!Object.hasOwn(AGENT_PROVIDERS, id)) {
    const error = new Error(`Proveedor de agente desconocido: ${id}`);
    error.code = "NILO_AGENT_PROVIDER_UNKNOWN";
    throw error;
  }
  return AGENT_PROVIDERS[id];
}
