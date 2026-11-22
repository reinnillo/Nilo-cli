// Máquina del tiempo (T2, 22.3.0): el modelo tal como estaba en un instante, deshaciendo hacia atrás el efecto de
// cada evento posterior (`effect`, puesto por el registro dueño en la actividad; nunca se lee la frase).
//
// Se reconstruye lo que los efectos cuentan: qué units y initiatives existían y el estado de su ciclo de código, el
// estado de cada delegación y qué preguntas del Human-Gate estaban pendientes. El resto del modelo (el siguiente
// paso, los totales) es el de ahora, y la vista lo dice. No cambia el modelo recibido: devuelve una copia.

/** El valor anterior al instante `at` de cada `ref|campo` que cambió después: el `from` del primer efecto posterior. */
function valuesBefore(activity, at) {
  const before = new Map();
  // La actividad va de lo más reciente a lo más antiguo: el último que se escribe es el más antiguo posterior a `at`.
  for (const entry of activity) {
    if (!entry.effect || !(entry.at > at)) continue;
    before.set(`${entry.effect.ref}|${entry.effect.field}`, entry.effect.from);
  }
  return before;
}

function rewind(view, activity, at) {
  const past = JSON.parse(JSON.stringify(view));
  const before = valuesBefore(activity, at);
  const value = (ref, field, current) => (before.has(`${ref}|${field}`) ? before.get(`${ref}|${field}`) : current);
  const existed = (ref) => value(ref, "planned", true) !== false;
  const later = (iso) => Boolean(iso) && iso > at;

  past.work.initiatives = past.work.initiatives.filter((initiative) => existed(initiative.id));
  for (const initiative of past.work.initiatives) {
    for (const phase of initiative.phases) {
      for (const block of phase.blocks) {
        block.units = block.units.filter((unit) => existed(unit.ref));
        for (const unit of block.units) {
          const state = value(unit.ref, "code_run.state", unit.code_run?.state ?? null);
          unit.code_run = state === null ? null : { ...(unit.code_run ?? {}), state };
        }
      }
    }
  }

  past.agents.delegations = past.agents.delegations
    .map((delegation) => ({ ...delegation, status: value(delegation.id, "status", delegation.status),
      dispatched_at: later(delegation.dispatched_at) ? null : delegation.dispatched_at,
      completed_at: later(delegation.completed_at) ? null : delegation.completed_at }))
    .filter((delegation) => delegation.status !== null);

  // Pendientes entonces: las de ahora que ya se habían abierto, y las respondidas después que ya estaban abiertas.
  const pendingThen = (initiative, question) => value(`${initiative}/${question.id}`, "status", "PENDING") === "PENDING";
  const groups = new Map(past.gate.initiatives.map((entry) => [entry.initiative_id,
    { ...entry, questions: entry.questions.filter((question) => pendingThen(entry.initiative_id, question)) }]));
  for (const question of past.gate.answered ?? []) {
    if (value(`${question.initiative_id}/${question.id}`, "status", "ANSWERED") !== "PENDING") continue;
    if (!groups.has(question.initiative_id)) {
      groups.set(question.initiative_id, { initiative_id: question.initiative_id, project_gate: question.project_gate, source: question.source, questions: [] });
    }
    groups.get(question.initiative_id).questions.push(question);
  }
  past.gate.initiatives = [...groups.values()].filter((entry) => entry.questions.length);
  past.gate.pending = past.gate.initiatives.reduce((total, entry) => total + entry.questions.length, 0);
  past.now = { ...past.now, signals: { ...past.now.signals, human_gate: past.gate.pending } };
  past.generated_at = at;
  past.past = true;
  return past;
}
