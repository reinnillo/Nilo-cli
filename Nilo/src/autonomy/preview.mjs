import { t } from "#core/texts";
import { nextAction } from "#work/next";
import { getWorkItem } from "#work/work-items";
import { admissionCapacity } from "#agents/admission";
import { projectRoleProfile } from "#agents/model-profile";
import { readUsage } from "#runtime/usage-ledger";
import { totalTokens } from "#runtime/usage-formats";

/**
 * Lo que el automático lanzaría en su primer despertar (CO3, 1.5.0).
 *
 * `autonomy:on` sólo validaba que las initiatives estuvieran vivas y avisaba en
 * texto de que podía gastar el cupo. Lo que hará ya lo sabe Nilo: el lote de
 * `next` con esa lista y el corte de lo desatendido (CO1), el perfil de cada rol
 * (modelo y esfuerzo, con la bajada por riesgo) y lo que gastaron de media las
 * units terminadas de ese rol en el proyecto. Aquí se junta, sin escribir nada.
 * Es una foto del momento: si el plan cambia, el despertar lanza otra cosa.
 */

/** Tokens medios por unit terminada (DONE) de `role`, por las mediciones de sus subagentes; null sin datos. */
async function meanTokensPerDoneUnit(root, role, cache) {
  const byUnit = new Map();
  for (const entry of await readUsage(root, { source: "subagent", role })) {
    if (!entry.unit || !entry.tokens) continue;
    byUnit.set(entry.unit, (byUnit.get(entry.unit) ?? 0) + totalTokens(entry.tokens));
  }
  const done = [];
  for (const [unit, tokens] of byUnit) {
    if (!cache.has(unit)) cache.set(unit, (await getWorkItem(root, unit).catch(() => null))?.item.status ?? null);
    if (cache.get(unit) === "DONE") done.push(tokens);
  }
  return done.length ? { tokens: Math.round(done.reduce((sum, value) => sum + value, 0) / done.length), units: done.length } : null;
}

/**
 * La vista previa del primer despertar con la lista `initiatives` en la cuenta
 * de `provider`: las units del primer lote, cortado por `unattended_batch` y por
 * los subagentes libres, con su rol, su modelo, su esfuerzo y su consumo medio.
 */
export async function autonomyPreview(root, { initiatives, provider }) {
  const payload = await nextAction({ project: root, scope: initiatives, unattended: true });
  const capacity = await admissionCapacity(root, Date.now(), { unattended: true });
  const free = capacity.subagents?.[provider]?.free ?? Infinity;
  const batch = (payload.launch?.units ?? []).filter((entry) => !entry.actor);
  const launched = batch.slice(0, Number.isFinite(free) ? free : batch.length);
  const statuses = new Map();
  const means = new Map();
  const units = [];
  for (const entry of launched) {
    const { item } = await getWorkItem(root, entry.unit);
    const role = entry.role ?? item.assigned_role ?? null;
    const profile = role ? await projectRoleProfile(root, provider, role, { risk: item.risk }) : null;
    if (role && !means.has(role)) means.set(role, await meanTokensPerDoneUnit(root, role, statuses));
    const mean = role ? means.get(role) : null;
    units.push({ unit: entry.unit, initiative: payload.launch.initiative, role, risk: item.risk, model: profile?.model ?? null, effort: profile?.thinking ?? null,
      mean_tokens_per_done_unit: mean ? mean.tokens : t("sin datos"), ...(mean ? { measured_units: mean.units } : {}) });
  }
  const waiting = [...(payload.launch?.waiting ?? []), ...batch.slice(launched.length).map((entry) => ({ unit: entry.unit, reason: "capacity" }))]
    .map(({ unit, reason }) => ({ unit, reason }));
  return { provider, units, ...(waiting.length ? { waiting } : {}),
    ...(units.length ? {} : { next: payload.next ? { do: payload.next.do, ...(payload.next.owner_decision ? { owner_decision: true } : {}) } : null }),
    ...(capacity.budget?.[provider]?.reached ? { budget: { reached: true, reopens_at: capacity.budget[provider].reopens_at } } : {}),
    note: t("es una foto de ahora: si el plan cambia antes del despertar, lanza otra cosa. Los tokens son la media de las units terminadas de ese rol en este proyecto") };
}
