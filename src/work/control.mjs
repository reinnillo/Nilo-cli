import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { ROLE_AGENT_ENV } from "#agents/role-env";
import { closingDue, openClosings, updateClosing } from "#work/closings";

/** Lo que este proceso puede terminar. Dentro del run de un rol no se lanza nada: su aislamiento puede no dejar commitear. */
const dueClosings = async (root) => (await openClosings(root)).filter((closing) => closingDue(closing) && (closing.release || !process.env[ROLE_AGENT_ENV]));

/** Con `control` tomado: suelta lo que otros dejaron apuntado y se queda con los runs a los que les falta lanzar lo siguiente. */
async function settleClosings(root, outcomes) {
  const runs = [];
  for (const closing of await dueClosings(root)) {
    if (closing.release) outcomes.set(closing.closing_id, await (await import("#work/claims")).settleRelease(root, closing));
    else {
      await updateClosing(root, { ...closing, at: new Date().toISOString(), waiting: false, tries: (closing.tries ?? 0) + 1 });
      runs.push(closing.block_run);
    }
  }
  return runs;
}

async function hold(root, operation) {
  let runs = [];
  try {
    return await withLock(harnessPaths(root).locks, "control", async () => {
      const outcomes = new Map();
      runs = await settleClosings(root, outcomes);
      return operation(outcomes);
    });
  } finally {
    // Lanzar toma otros candados y tarda: va fuera de éste y en otro proceso, el supervisor del propio run.
    if (runs.length) {
      const { detachClosing } = await import("#execution/block-run");
      for (const run of runs) await detachClosing(root, run).catch(() => {});
    }
  }
}

/**
 * El candado `control`: lo toma quien cambia el reparto del trabajo (claims, delegaciones, preguntas, hallazgos, el árbol), y
 * se pide sólo aquí. No es reentrante: quien ya lo tiene no lo vuelve a pedir.
 *
 * Antes de lo suyo termina los cierres que encontraron a Nilo ocupado (CA1, 1.8.5), y al soltarlo mira otra vez: si alguien no
 * pudo cerrar porque lo tenía él, es quien lo termina. `operation` recibe lo que se soltó, por apunte.
 */
export async function withControl(root, operation) {
  let entered = false;
  try { return await hold(root, (outcomes) => { entered = true; return operation(outcomes); }); } finally {
    // Quien no pudo entrar no espera otra vez: lo suyo lo termina quien lo tiene.
    if (entered && (await dueClosings(root)).length) await finishClosings(root);
  }
}

/** Termina lo que haya apuntado. Con Nilo ocupado no hace falta: lo hará quien lo tiene ocupado. */
export async function finishClosings(root) {
  try { await hold(root, () => {}); } catch (error) { if (error.code !== "LOCK-BUSY") throw error; }
}
