/**
 * De qué commit parte el candidato de la unit: la base desde la que se midió la
 * primera entrega (el rango que declaró o el HEAD con que se abrió su ronda), y
 * si no, el HEAD con que se abrió el run. Sólo un run sin `base_commit` cae al
 * HEAD sobre el que se entregó.
 *
 * El candidato es todo lo que el run entregó, no la última ronda. Un run abierto
 * sobre otro sin certificar hereda su base: el trabajo anterior sigue formando
 * parte del candidato y no puede desaparecer de lo que se audita.
 */
export function candidateBase(run) {
  const first = (run?.rounds ?? []).find((round) => round.developer);
  return run?.inherited?.base_commit ?? first?.developer?.diff?.base ?? run?.base_commit ?? first?.developer?.candidate?.base?.commit_sha ?? null;
}

/**
 * La otra mitad de la base (R3, 20.1.0): lo que la reserva tenía sin trackear al
 * abrir el run, con su hash. Se hereda con la base del commit, del mismo run: la
 * del run nuevo ya contiene lo que entregaron los anteriores sin commitear, y
 * medir con ella lo borraría del candidato. Vacía si al abrir había trabajo a
 * medias: entonces todo lo que había es de la entrega (FE1, 1.7.4).
 */
export function candidateUntrackedBase(run) {
  return (run?.inherited ? run.inherited.untracked_base : run?.untracked_base) ?? {};
}
