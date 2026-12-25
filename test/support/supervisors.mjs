import { listExternalRuns } from "#agents/external-runs";

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Espera a que salgan los supervisores desacoplados del proyecto. Un run terminado
 * no significa que su supervisor ya no escriba: después del final anota el consumo
 * y las etapas, y borrar la carpeta en ese momento falla.
 */
export async function supervisorsGone(root) {
  const pids = (await listExternalRuns(root)).map((run) => run.runner?.pid).filter((pid) => pid && pid !== process.pid);
  const limit = Date.now() + 60_000;
  while (pids.some(alive)) {
    if (Date.now() > limit) throw new Error(`siguen vivos los supervisores ${pids.filter(alive).join(", ")}`);
    await new Promise((done) => { setTimeout(done, 50); });
  }
}
