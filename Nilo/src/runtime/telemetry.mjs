/** La duración de un tramo, con sus extremos en ISO: la historia y los runs la registran igual. */
export function runtimeTiming(startedAt, finishedAt = new Date().toISOString()) {
  const started = new Date(startedAt).toISOString();
  const finished = new Date(finishedAt).toISOString();
  return { started_at: started, finished_at: finished, duration_ms: Math.max(0, Date.parse(finished) - Date.parse(started)) };
}
