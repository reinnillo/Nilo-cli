import { parseBlockRef } from "#work/blocks";
import { unitKey } from "#work/unit-ref";

/**
 * Dónde deja un agente el fichero que entrega a la CLI (RP1, 1.4.1): la
 * respuesta del developer, el diagnóstico del debugger y los checks del
 * auditor. `cliInputPath` confina la entrada a la instalación (E1, 20.1.0), pero
 * nadie le daba un sitio: `next` proponía el literal `PATH`, cada agente elegía,
 * `/tmp` se rechazaba y la raíz se llenaba de restos. La ruta sale de aquí, va
 * escrita en el comando que dan `next` y el `launch_prompt`, y vive en
 * `.Nilo/runtime/`, fuera del diff de la entrega.
 *
 * Una unit, una carpeta junto a su run (`code-runs/<unit>/`), con un fichero
 * por ronda; un bloque, una carpeta junto a su registro de auditoría. Las rutas
 * son relativas a la raíz del proyecto, como la que da `memory:review:finish`.
 */
const RUNTIME = ".Nilo/runtime";

/** `response` del developer o `diagnosis` del debugger, en la ronda `round` del run de la unit. */
export function unitDeliveryPath(unitId, kind, round = 1) {
  return `${RUNTIME}/code-runs/${unitKey(unitId)}/${kind}-r${round}.json`;
}

/** `check-results` del auditor o `diagnosis` del debugger de un bloque. */
export function blockDeliveryPath(blockRef, kind) {
  const { initiative_id: initiative, block_id: block } = parseBlockRef(blockRef);
  return `${RUNTIME}/block-audits/${initiative}/${block}/${kind}.json`;
}
