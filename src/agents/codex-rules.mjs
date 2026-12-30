import { ASKED_ORDER } from "#execution/asked-order";
import { stored, t, toOwner, wordings } from "#core/texts";

/**
 * Las reglas de Nilo para Codex (CD3, 1.8.6): `.codex/rules/nilo.rules`, el equivalente de los permisos que lleva Claude Code
 * (`NILO_RULES`). Codex encierra cada orden en la carpeta del proyecto, y Nilo guarda fuera lo que es del equipo: con la regla,
 * sus órdenes corren fuera de ese encierro, como en Claude, también las que ejecutan otra (las pruebas de un encargo).
 *
 * Contrastado con 0.159.0 y 0.180.0: sólo vale para una orden de Nilo suelta. Unida a otra, con una tubería, una redirección o
 * una variable, corre encerrada entera, así que nada ajeno se cuela detrás de una de Nilo.
 *
 * La segunda es la que hace que Codex le pregunte al propietario (CD2, 1.8.6): entre dos reglas manda la más estricta, y sólo
 * alcanza a la orden que escribe el hook para una delicada (`#execution/asked-order`).
 *
 * Guardar en git no lleva regla `prompt`: Codex pregunta y aun con el sí la corre encerrada, y con la aprobación en `never` la
 * rechaza donde hoy funciona. Lo dice `#agents/codex-after` cuando el encierro la frena.
 */
export const CODEX_RULES = ".codex/rules/nilo.rules";

const NAMES = JSON.stringify(["nilo", "nilo.cmd"]);

/** Lo que Codex enseña junto a la pregunta, que es para el propietario y va en su idioma. */
const ASK = stored("Nilo: esta orden no tiene vuelta atrás. Es la que va entre comillas, y tu sí vale para ella una vez.");

const written = (ask) => `# Written by Nilo (nilo agents:integration), which removes it with --remove. Do not edit.
prefix_rule(
    pattern = [${NAMES}],
    decision = "allow",
    justification = "Nilo keeps its state outside the project",
)
prefix_rule(
    pattern = [${NAMES}, ${JSON.stringify(ASKED_ORDER)}],
    decision = "prompt",
    justification = ${JSON.stringify(ask)},
)
`;

export const codexRules = () => written(toOwner(() => t(ASK)));
/** ¿Son éstas las de esta versión, en cualquiera de los idiomas en que se escriben? */
export const currentCodexRules = (text) => text !== null && wordings(ASK).some((ask) => text === written(ask));
