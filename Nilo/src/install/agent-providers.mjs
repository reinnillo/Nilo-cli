/**
 * Una sola definición por proveedor de agente para la instalación guiada: qué se
 * instala, cómo se detecta y se comprueba su sesión, dónde está la guía oficial para
 * instalar eso mismo y cómo se empieza con la primera petición. La guía apunta a la
 * instalación de lo que se comprueba, no a otra aplicación.
 *
 * Dos clases (1.3.0). `cli`: su CLI oficial de npm, que el instalador puede instalar y
 * abrir en una consola con la petición ya enviada. `app`: una aplicación de escritorio
 * que trae su propio agente; se detecta por el esquema de enlaces que registra al
 * instalarse, su sesión no se puede comprobar desde fuera y no hay enlace documentado
 * que la abra en una carpeta, así que la pantalla final guía los pasos. Quien no
 * programa trabaja desde la app del modelo; la terminal queda para quien la quiera.
 */
import { t } from "#core/texts";
export const AGENT_PROVIDERS = Object.freeze({
  // La sección Code de la app de Claude trae su propio Claude Code, que lee el CLAUDE.md y los hooks del
  // proyecto como el CLI: verificado en el recorrido limpio de 1.3.0 en Windows. Sólo Windows: es la vía
  // sin terminal que se exige allí, y en Linux la app está en beta.
  claudeApp: Object.freeze({
    id: "claudeApp",
    kind: "app",
    label: t("App de Claude"),
    platforms: Object.freeze(["win32"]),
    protocol: "claude",
    guide: "https://claude.ai/download",
  }),
  claude: Object.freeze({
    id: "claude",
    kind: "cli",
    label: "Claude Code (terminal)",
    command: "claude",
    // Su postinstall descarga el binario nativo: se instala con sus scripts, como indica su guía.
    npmPackage: "@anthropic-ai/claude-code",
    sessionArgs: Object.freeze(["auth", "status"]),
    guide: "https://code.claude.com/docs/en/setup",
  }),
  codex: Object.freeze({
    id: "codex",
    kind: "cli",
    label: "Codex (terminal)",
    command: "codex",
    npmPackage: "@openai/codex",
    sessionArgs: Object.freeze(["login", "status"]),
    guide: "https://developers.openai.com/codex/cli",
  }),
});

export const FIRST_REQUEST = t("Explora este proyecto con Nilo. Revisa su estructura y prepara el informe de exploración inicial antes de proponer cambios.");

export function agentProvider(id) {
  if (!Object.hasOwn(AGENT_PROVIDERS, id)) {
    const error = new Error(t`Proveedor de agente desconocido: ${id}`);
    error.code = "NILO_AGENT_PROVIDER_UNKNOWN";
    throw error;
  }
  return AGENT_PROVIDERS[id];
}

/** Un proveedor de la clase pedida; instalar o abrir en consola algo que no es un CLI es un error, no un caso más. */
export function providerOfKind(id, kind) {
  const provider = agentProvider(id);
  if (provider.kind !== kind) {
    const error = new Error(kind === "cli" ? t`${provider.label} no se instala ni se abre desde la terminal` : t`${provider.label} no se abre como aplicación`);
    error.code = "NILO_AGENT_PROVIDER_KIND";
    throw error;
  }
  return provider;
}

/** Los proveedores que la instalación guiada ofrece en un sistema, en orden: el primero es el recomendado. */
export const guidedProviders = (platform = process.platform) =>
  Object.values(AGENT_PROVIDERS).filter((provider) => !provider.platforms || provider.platforms.includes(platform));
