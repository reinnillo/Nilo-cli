import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { redactSecrets } from "#execution/redact-secrets";
import { projectActivity } from "#view/activity";
import { renderShell, uiBundle } from "#view/bundle";
import { niloFiles, readListed } from "#view/files";
import { projectView } from "#view/project-view";

/**
 * `nilo view --export FILE` (S3, 18.1.0): la vista en un solo HTML que se abre
 * sin servidor y se puede enviar a quien no tiene el repo. Es el mismo frontend
 * que sirve `nilo view`, con el modelo, la actividad y los ficheros incrustados
 * en vez de pedidos a la API. Los ficheros grandes van en el inventario pero sin
 * su contenido, para que la copia no crezca sin límite.
 */

const ACTIVITY_LIMIT = 500;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/** En la copia compartible, los textos del modelo y la actividad pasan por el mismo redactor que los ficheros. */
function redactValues(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValues);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactValues(entry)]));
  return value;
}

/** La copia se envía a otros: de las cuentas lleva lo que gastaron en este proyecto, no el cupo ni las demás de la máquina (MC5, 1.7.3). */
const shareable = (view) => ({ ...view, usage: { ...view.usage, accounts: view.usage.accounts.filter((account) => account.executions).map((account) => ({ ...account, limits: null, limits_problem: undefined })) } });

export async function exportView({ project = ".", out, now = new Date() } = {}) {
  if (typeof out !== "string" || !out.trim()) throw new Error(t("VIEW-EXPORT-OUT-REQUIRED: --export necesita el fichero de salida"));
  const root = await resolveProject(project);
  const [view, activity, files, bundle] = await Promise.all([projectView(root, { now }), projectActivity(root, { limit: ACTIVITY_LIMIT }),
    niloFiles(root), uiBundle()]);
  const contents = {};
  let total = 0;
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES || total + file.size > MAX_TOTAL_BYTES) continue;
    contents[file.path] = await readListed(root, file);
    total += file.size;
  }
  const data = { exported_at: now.toISOString(), view: redactValues(shareable(view)), activity: redactValues(activity), files, contents };
  const html = renderShell({ title: `Nilo · ${view.project.name}`, inline: { ...bundle, data } });
  const file = resolve(out);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, html, "utf8");
  return { file, bytes: Buffer.byteLength(html), files: files.length, embedded: Object.keys(contents).length };
}
