import { lstat, readFile, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { archivedIds } from "#core/archive-marks";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { summarizeStages } from "#runtime/timing-ledger";
import { compactUsage } from "#runtime/usage-ledger";
import { KEEP_RULES, RETENTION_DAYS, RETENTION_MS, runtimeArea, sizeOf, sizeText } from "#work/runtime-areas";
import { unitKey } from "#work/unit-ref";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";

/**
 * Lo que `.Nilo/runtime/` guarda de más (RT2, 1.8.0). Cada módulo escribía sus
 * registros y ninguno decidía cuándo dejan de servir: en ITResolve eran 3,2 GB.
 * El plazo de cada área está en su tabla (`#work/runtime-areas`); aquí sólo se aplica.
 *
 * Nunca se borra lo de una unit abierta, un run sin terminar ni una ruta que
 * nombra un hallazgo, el plan abierto, una nota o la memoria: lo que fijó un
 * hallazgo antes de 5.20.1 no tiene otra copia.
 *
 * `nilo runtime:clean` enseña y con `--apply` borra. Sola limpia, como mucho una
 * vez al día y sólo cuando el propietario ya lo hizo una vez, lo que se rehace y lo
 * vencido de units cerradas; al actualizar, las copias que ya no son la última.
 */

const DAY = 24 * 60 * 60 * 1000;
const MAX_TEXT = 5 * 1024 * 1024;
const cleanupPath = (root) => join(harnessPaths(root).runtime, "cleanup.json");
const children = (path) => readdir(path, { withFileTypes: true }).catch(() => []);

/** Lo que ocupa y su último cambio, sin seguir enlaces. */
async function measured(path) {
  const info = await lstat(path).catch(() => null);
  if (!info) return { bytes: 0, touched: 0 };
  if (!info.isDirectory()) return { bytes: info.size, touched: info.mtimeMs };
  const inside = await Promise.all((await children(path)).map((entry) => measured(join(path, entry.name))));
  return { bytes: inside.reduce((sum, entry) => sum + entry.bytes, 0), touched: inside.length ? Math.max(...inside.map((entry) => entry.touched)) : info.mtimeMs };
}

/** Las rutas de `runtime/` que nombra lo que sigue valiendo: hallazgos, plan abierto, exploración, notas y memoria. */
async function citedPaths(root, open) {
  const paths = harnessPaths(root); const cited = new Set(); const { harness } = paths;
  // Lo que instala Nilo (sus guías nombran `legacy-16`) no es estado del proyecto.
  const installed = new Set((await readJson(paths.manifest).catch(() => null))?.managed?.map((entry) => join(root, entry.path)) ?? []);
  const read = async (path) => {
    for (const entry of await children(path)) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { await read(child); continue; }
      if (!entry.isFile()) continue;
      await scan(child);
    }
  };
  const scan = async (file) => {
    const info = await lstat(file).catch(() => null);
    if (!info || info.size > MAX_TEXT || installed.has(file)) return;
    // En JSON las barras de Windows van dobles.
    const text = (await readFile(file, "utf8")).replaceAll(/\\+/g, "/");
    for (const [, path] of text.matchAll(/\.Nilo\/runtime\/([^\s"'`<>|*?,;()[\]{}]+)/g)) cited.add(path.replace(/[/.:]+$/, "").toLowerCase());
  };
  for (const entry of await children(harness)) {
    if (["runtime", "sessions"].includes(entry.name)) continue;
    const path = join(harness, entry.name);
    if (entry.name === "work") for (const part of await children(path)) { if (part.name !== "history") await (part.isDirectory() ? read(join(path, part.name)) : scan(join(path, part.name))); }
    else await (entry.isDirectory() ? read(path) : scan(path));
  }
  await read(paths.findings);
  for (const key of open) await scan(join(paths.codeRuns, `${key}.json`));
  return [...cited];
}

/** Lo que se conoce del proyecto para decidir: units abiertas, cuándo se cerró cada una y qué se nombra. */
async function context(root, now) {
  const open = new Set([...(await unitLocations(root)).keys()].map(unitKey));
  const closed = new Map();
  for (const [id, { item, path }] of await archivedUnitLocations(root)) closed.set(unitKey(id), Date.parse(item.updated_at ?? "") || (await lstat(path)).mtimeMs);
  const cited = await citedPaths(root, open);
  return { now, open, closed, isCited: (path) => { const own = path.toLowerCase(); return cited.some((entry) => entry === own || entry.startsWith(`${own}/`) || own.startsWith(`${entry}/`) && entry.includes("/")); } };
}

/** La unit de una entrada, por su nombre: la abierta o cerrada cuya clave lleva. */
function unitOf(name, { open, closed }) {
  const has = (key) => name === key || name.startsWith(`${key}-`) || name.startsWith(`${key}.`) || name.includes(`-${key}-`) || name.includes(`-${key}.`);
  // Lo abierto manda, y basta con que lo mencione.
  const live = [...open].find((key) => name.toLowerCase().includes(key.toLowerCase()));
  return live ?? [...closed.keys()].filter(has).sort((left, right) => right.length - left.length)[0] ?? null;
}

/** Lo vencido de un área con plazo en días: `{ path, bytes, auto }`. */
async function expiredEntries(root, area, known) {
  const { runtime } = harnessPaths(root); const cutoff = known.now - RETENTION_MS; const expired = [];
  const consider = async (path, { unit = unitOf(path.split("/").at(-1), known), except = [] } = {}) => {
    if (unit && known.open.has(unit) || known.isCited(path)) return;
    const { bytes, touched } = await measured(join(runtime, path));
    if (touched > cutoff || unit && (known.closed.get(unit) ?? 0) > cutoff) return;
    // Un registro sin nombre de unit la lleva dentro.
    const owner = unit ?? (area.name === "execution" ? await readJson(join(runtime, path)).then((run) => (run.work_item_id ? unitKey(run.work_item_id) : null), () => null) : null);
    if (owner && (known.open.has(owner) || (known.closed.get(owner) ?? 0) > cutoff)) return;
    expired.push({ path, bytes, ...(except.length ? { except } : {}), auto: area.type === "derived" || Boolean(owner && known.closed.has(owner)) });
  };
  if (area.name === "metrics") {
    for (const entry of await children(join(runtime, "metrics", "reads"))) await consider(`metrics/reads/${entry.name}`, { unit: null });
    return expired;
  }
  if (area.name === "external") {
    const entries = await children(join(runtime, "external")); const archived = archivedIds(entries);
    for (const entry of entries.filter((candidate) => candidate.isDirectory() && archived.has(candidate.name))) {
      const record = await readJson(join(runtime, "external", entry.name, "run.json")).catch(() => null);
      if (!record || record.contents_removed_at) continue;
      await consider(`external/${entry.name}`, { unit: record.work_item_id ? unitKey(record.work_item_id) : null, except: ["run.json"] });
    }
    return expired;
  }
  for (const entry of await children(join(runtime, area.name))) {
    if (area.name === "execution" && entry.isDirectory()) {
      for (const run of await children(join(runtime, area.name, entry.name))) await consider(`${area.name}/${entry.name}/${run.name}`);
    } else await consider(`${area.name}/${entry.name}`);
  }
  return expired;
}

/** Las copias de actualización anteriores a la última completa, que es la que permite volver atrás. */
async function oldBackups(root, known) {
  const { runtime } = harnessPaths(root); const copies = [];
  for (const version of await children(join(runtime, "upgrades"))) {
    if (!version.isDirectory()) continue;
    for (const copy of await children(join(runtime, "upgrades", version.name))) {
      if (copy.isDirectory()) copies.push({ path: `upgrades/${version.name}/${copy.name}`, id: copy.name, complete: await exists(join(runtime, "upgrades", version.name, copy.name, "backup-manifest.json")) });
    }
  }
  const last = copies.filter((copy) => copy.complete).sort((left, right) => right.id.localeCompare(left.id))[0];
  const old = last ? copies.filter((copy) => copy.id.localeCompare(last.id) < 0 && !known.isCited(copy.path)) : [];
  return Promise.all(old.map(async ({ path }) => ({ path, bytes: await sizeOf(join(runtime, path)), auto: false })));
}

const WHY = Object.freeze({ days: t`nadie lo toca desde hace más de ${RETENTION_DAYS} días y su trabajo está cerrado`, last: t("copias anteriores a la última, que se conserva y permite volver atrás") });

/** Qué ocupa cada cosa y qué sobra. No escribe nada. */
async function plan(root, { now, only = null }) {
  const { runtime } = harnessPaths(root); const known = await context(root, now);
  const areas = []; const named = [];
  for (const entry of (await children(runtime)).sort((left, right) => left.name.localeCompare(right.name))) {
    const area = runtimeArea(entry.name);
    if (only && !only.includes(area?.name)) continue;
    const bytes = await sizeOf(join(runtime, entry.name));
    if (!area || area.keep === "named") {
      named.push({ name: entry.name, bytes, why: area ? area.label : t("no es de Nilo: alguien lo dejó ahí"), cited: known.isCited(entry.name) });
      continue;
    }
    const removes = ["days", "summary"].includes(area.keep) && entry.isDirectory() ? await expiredEntries(root, area, known) : area.keep === "last" ? await oldBackups(root, known) : [];
    areas.push({ area, name: entry.name, bytes, removes });
  }
  return { areas, named };
}

async function remove(root, entries) {
  const { runtime } = harnessPaths(root); const failed = []; let bytes = 0; let count = 0;
  for (const entry of entries) {
    const path = join(runtime, entry.path);
    try {
      if (entry.except) {
        for (const child of await children(path)) if (!entry.except.includes(child.name)) await rm(join(path, child.name), { recursive: true, force: true, maxRetries: 3 });
        await writeJsonAtomic(join(path, "run.json"), { ...await readJson(join(path, "run.json")), contents_removed_at: new Date().toISOString() });
      } else {
        await rm(path, { recursive: true, force: true, maxRetries: 3 });
        // La carpeta de una versión sin copias ya no dice nada.
        if (entry.path.startsWith("upgrades/")) await rmdir(join(path, "..")).catch((error) => { if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error; });
      }
      bytes += entry.bytes; count += 1;
    } catch (error) { failed.push({ path: `.Nilo/runtime/${entry.path}`, why: error.message }); }
  }
  return { count, bytes, failed };
}

/** `nilo runtime:clean [--apply] [--delete NAME,NAME]`. */
export async function cleanRuntime({ project = ".", apply = false, names = [], now = Date.now() } = {}) {
  const root = await resolveProject(project);
  const run = async () => {
    const { areas, named } = await plan(root, { now });
    for (const name of names) {
      const entry = named.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(t`RUNTIME-CLEAN-NAME: ${name} no está entre lo que se borra nombrándolo${named.length ? ` (${named.map((candidate) => candidate.name).join(", ")})` : t(": no hay nada así")}`);
      if (entry.cited) throw new Error(t`RUNTIME-CLEAN-CITED: ${name} lo nombra un hallazgo, una nota o el plan abierto y puede ser su única copia; no se borra`);
    }
    const chosen = named.filter((entry) => names.includes(entry.name));
    const metrics = { usage: await compactUsage(root, { apply }), stages: await summarizeStages(root, { before: now - RETENTION_MS, apply }) };
    const freedMetrics = metrics.usage.bytes + metrics.stages.bytes;
    const expired = areas.flatMap((entry) => entry.removes);
    const bytes = [...expired, ...chosen].reduce((sum, entry) => sum + entry.bytes, freedMetrics);
    const total = [...areas, ...named].reduce((sum, entry) => sum + entry.bytes, 0);
    const report = { schema_version: "1.0.0", applied: apply, total: sizeText(total), total_bytes: total,
      areas: areas.filter((entry) => entry.bytes).sort((left, right) => right.bytes - left.bytes).map((entry) => {
        const own = entry.area.name === "metrics" ? { count: metrics.usage.lines + metrics.stages.lines + entry.removes.length, bytes: freedMetrics + entry.removes.reduce((sum, item) => sum + item.bytes, 0) } : { count: entry.removes.length, bytes: entry.removes.reduce((sum, item) => sum + item.bytes, 0) };
        return { name: entry.name, what: entry.area.label, type: entry.area.type, size: sizeText(entry.bytes), bytes: entry.bytes, keep: KEEP_RULES[entry.area.keep],
          ...(own.count ? { removes: { count: own.count, size: sizeText(own.bytes), bytes: own.bytes,
            why: WHY[entry.area.keep] ?? t`medidas repetidas, lo que leyó cada agente hace más de ${RETENTION_DAYS} días y los tiempos de entonces, que quedan resumidos por mes`,
            ...(entry.removes.length ? { first: entry.removes.slice(0, 3).map((item) => `.Nilo/runtime/${item.path}`) } : {}) } } : {}) };
      }),
      ...(named.length ? { only_if_named: named.sort((left, right) => right.bytes - left.bytes).map(({ name, bytes: size, why, cited }) => ({ name, size: sizeText(size), bytes: size, why, ...(cited ? { kept: t("lo nombra un hallazgo, una nota o el plan abierto") } : {}) })) } : {}) };
    if (!apply) {
      const deletable = named.filter((entry) => !entry.cited).map((entry) => entry.name);
      return { ...report, would_free: sizeText(bytes), would_free_bytes: bytes,
        next: bytes ? t("nilo runtime:clean --apply borra lo de «removes»; no se deshace") : t("no sobra nada que se borre sin nombrarlo"),
        ...(deletable.length && !names.length ? { to_delete_named: `nilo runtime:clean --apply --delete ${deletable.join(",")}` } : {}) };
    }
    const { count, bytes: freed, failed } = await remove(root, [...expired, ...chosen.map((entry) => ({ path: entry.name, bytes: entry.bytes }))]);
    await writeJsonAtomic(cleanupPath(root), { schema_version: "1.0.0", at: new Date(now).toISOString(), by: "order", removed: count, bytes: freed + freedMetrics });
    return { ...report, freed: sizeText(freed + freedMetrics), freed_bytes: freed + freedMetrics, removed: count, ...(failed.length ? { failed } : {}) };
  };
  return apply ? withLock(harnessPaths(root).locks, "runtime-clean", run, { staleMs: 10 * 60_000 }) : run();
}

/** Lo que Nilo limpia solo: nada hasta que el propietario lo hizo una vez. `upgraded` son las copias, al terminar una actualización. */
export async function cleanExpired(root, { now = Date.now(), upgraded = false } = {}) {
  const last = await readJson(cleanupPath(root)).catch(() => null);
  if (!last || !upgraded && now - Date.parse(last.at) < DAY) return null;
  return withLock(harnessPaths(root).locks, "runtime-clean", async () => {
    const { areas } = await plan(root, { now, only: upgraded ? ["upgrades"] : null });
    const { count, bytes, failed } = await remove(root, areas.flatMap((entry) => entry.removes).filter((entry) => upgraded || entry.auto));
    if (!upgraded) await writeJsonAtomic(cleanupPath(root), { schema_version: "1.0.0", at: new Date(now).toISOString(), by: "nilo", removed: count, bytes });
    return { removed: count, freed: sizeText(bytes), ...(failed.length ? { failed } : {}) };
  }, { staleMs: 10 * 60_000 });
}

/** Cuántas copias de actualización hay, para que `doctor` diga si sobran. */
export async function backupCopies(root) {
  let copies = 0;
  for (const version of await children(join(harnessPaths(root).runtime, "upgrades"))) if (version.isDirectory()) copies += (await children(join(harnessPaths(root).runtime, "upgrades", version.name))).filter((entry) => entry.isDirectory()).length;
  return copies;
}
