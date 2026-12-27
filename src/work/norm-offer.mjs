import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { patternContains, patternsIntersect } from "#execution/code-unit";
import { memoryEntries } from "#knowledge/memory";
import { ecosystemApps } from "#quality/architecture";

/**
 * Ofrecerle al propietario preparar la norma de una app (NP1, 1.8.3): cómo es, cómo debe verse y qué hay que proteger. Sale
 * junto al paso, una sola vez por app, cuando hay trabajo de pantallas en ella y ninguna entrada de la memoria la rige. No
 * detiene nada, y no contestar o decir que no vale igual: no se vuelve a ofrecer. Lo ofrecido queda en
 * `.Nilo/work/norm-offers.json`, con el plan, para que otra máquina tampoco lo repita.
 */
const offersPath = (root) => join(harnessPaths(root).work, "norm-offers.json");

async function offeredApps(root) {
  try { return (await readJson(offersPath(root))).offered ?? {}; }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

const isScreenWork = (item) => item.visual === true || item.assigned_role === "ui-ux";
const inside = (app, path) => app === "." || patternsIntersect(path, `${app}/**`);

/** ¿Es la norma de esta app, o de una parte suya? La que comparten varias (una misma carcasa) no dice cómo es ninguna. */
const isOwnNorm = (entry, app) => (entry.applies_to ?? []).some((pattern) => app === "." || patternContains(app, pattern));

/** Las apps sin norma con trabajo de pantallas abierto que nadie ha ofrecido. El árbol sólo se recorre si hay ese trabajo. */
export async function appsWithoutNorm(root, { open, tree }) {
  const written = open.filter(isScreenWork).flatMap((item) => item.write_set ?? []);
  if (!written.length) return [];
  let entries;
  try { entries = (await memoryEntries(root, { readOnly: true })).filter((entry) => !entry.withheld && !entry.closed); }
  catch (error) { if (error.code === "MEMORY-TRANSACTION-PENDING") return []; throw error; }
  const offered = await offeredApps(root);
  const found = ecosystemApps(root, tree()).map((app) => app.directory);
  // Un proyecto sin manifiestos es una sola app.
  return (found.length ? found : ["."]).filter((app) => !offered[app] && written.some((path) => inside(app, path)) && !entries.some((entry) => isOwnNorm(entry, app)));
}

export function normOfferPayload(apps) {
  const names = apps.filter((app) => app !== ".").map((app) => basename(app));
  return { apps,
    question: names.length ? t`Voy a trabajar en pantallas de ${names.join(", ")}. ¿Preparo antes una hoja corta con cómo es, cómo debe verse y qué hay que cuidar? Busco lo que ya tengas escrito y te lo enseño; también me vale un documento, un enlace o unas frases tuyas.`
      : t("Voy a trabajar en pantallas de tu proyecto. ¿Preparo antes una hoja corta con cómo es, cómo debe verse y qué hay que cuidar? Busco lo que ya tengas escrito y te lo enseño; también me vale un documento, un enlace o unas frases tuyas."),
    guide: "knowledge-placement",
    why: t("ninguna entrada de la memoria rige estas apps y hay pantallas por hacer: ofrécelo una vez, sin parar el trabajo. Con su sí, sigue «Norms of an app or a brand» de la guía; sin él, sigue igual: no se vuelve a ofrecer. No inventes una identidad: propón sólo lo que está escrito") };
}

/** Quedan ofrecidas al entregar el `next` que las llevaba. */
export async function recordNormOffered(root, apps, now = new Date()) {
  await withLock(harnessPaths(root).locks, "norm-offers", async () => {
    const offered = await offeredApps(root);
    await writeJsonAtomic(offersPath(root), { schema_version: "1.0.0",
      offered: { ...offered, ...Object.fromEntries(apps.filter((app) => !offered[app]).map((app) => [app, { at: now.toISOString() }])) } });
  });
}
