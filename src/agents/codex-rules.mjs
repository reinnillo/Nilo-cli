/**
 * Las reglas de Nilo para Codex (CD3, 1.8.6): `.codex/rules/nilo.rules`, el equivalente de los permisos que lleva Claude Code
 * (`NILO_RULES`). Codex encierra cada orden en la carpeta del proyecto, y Nilo guarda fuera lo que es del equipo: con la regla,
 * sus órdenes corren fuera de ese encierro, como en Claude, también las que ejecutan otra (las pruebas de un encargo).
 *
 * Contrastado con 0.159.0 y 0.180.0: sólo vale para una orden de Nilo suelta. Unida a otra, con una tubería, una redirección o
 * una variable, corre encerrada entera, así que nada ajeno se cuela detrás de una de Nilo.
 *
 * Guardar en git no lleva regla `prompt`: Codex pregunta y aun con el sí la corre encerrada, y con la aprobación en `never` la
 * rechaza donde hoy funciona. Lo dice `#agents/codex-after` cuando el encierro la frena.
 */
export const CODEX_RULES = ".codex/rules/nilo.rules";

const NAMES = JSON.stringify(["nilo", "nilo.cmd"]);

/** Siempre en inglés, lo lea quien lo lea: se compara tal cual para saber si está al día. */
export const codexRules = () => `# Written by Nilo (nilo agents:integration), which removes it with --remove. Do not edit.
prefix_rule(
    pattern = [${NAMES}],
    decision = "allow",
    justification = "Nilo keeps its state outside the project",
)
`;
