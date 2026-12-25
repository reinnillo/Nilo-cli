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

/**
 * ¿Es uno de estos ficheros? Los redacta quien entrega, y la protección de
 * `.Nilo/` lo consulta (FE2, 1.7.4): hasta 1.7.3 negaba al agente la ruta que
 * su encargo le daba, y su trabajo se quedaba en otro sitio o sin entregar.
 */
export const isDeliveryPath = (path) => /^\.Nilo\/runtime\/(?:code-runs\/[^/]+\/(?:response|diagnosis)-r\d+|block-audits\/[^/]+\/[^/]+\/(?:check-results|diagnosis))\.json$/.test(path);

/** La orden que entrega ese fichero (FE2, 1.7.4): la misma en `next` y en el aviso a quien termina sin entregar. */
export function unitDeliveryCommand(run, kind, identity, outcomes = []) {
  const path = unitDeliveryPath(run.unit_id, kind, run.round);
  return kind === "response" ? `nilo code:run:develop --id ${run.unit_id} ${identity} --response ${path}`
    : `nilo code:run:debug --id ${run.unit_id} ${identity} --diagnosis ${path} --outcome ${outcomes.join("|")}`;
}

/** `check-results` del auditor o `diagnosis` del debugger de un bloque. */
export function blockDeliveryPath(blockRef, kind) {
  const { initiative_id: initiative, block_id: block } = parseBlockRef(blockRef);
  return `${RUNTIME}/block-audits/${initiative}/${block}/${kind}.json`;
}

/** La orden que entrega el fichero del auditor o del debugger de un bloque. */
export function blockDeliveryCommand(blockRef, role, identity, culprits = ["UNIT"]) {
  return role === "auditor" ? `nilo code:block:audit --block ${blockRef} ${identity} --check-results ${blockDeliveryPath(blockRef, "check-results")}`
    : `nilo code:block:diagnose --block ${blockRef} ${identity} --diagnosis ${blockDeliveryPath(blockRef, "diagnosis")} --culprit ${[...culprits, "preexisting"].join("|")}`;
}
