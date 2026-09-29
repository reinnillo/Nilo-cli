/**
 * De qué commit parte el candidato de la unit: la base desde la que se midió la
 * primera entrega (el rango que declaró o el HEAD con que se abrió su ronda), y
 * si no, el HEAD con que se abrió el run. Sólo un run sin `base_commit` cae al
 * HEAD sobre el que se entregó.
 *
 * El candidato es todo lo que el run entregó, no la última ronda. Un run abierto
 * sobre otro sin certificar hereda su base: el trabajo anterior sigue formando
 * parte del candidato y no puede desaparecer del plan de calidad.
 */
export function candidateBase(run) {
  const first = (run?.rounds ?? []).find((round) => round.developer);
  return run?.inherited?.base_commit ?? first?.developer?.diff?.base ?? run?.base_commit ?? first?.developer?.candidate?.base?.commit_sha ?? null;
}
