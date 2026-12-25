import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "#core/paths";
import { DEFAULT_ACCOUNT, providersDirectory } from "#agents/external-providers";
import { t } from "#core/texts";

/**
 * Lo que `upgrade` hace al llevar un proyecto a 21.6.0 (R1): el estado de cada
 * proveedor externo pasa a ser el de una cuenta. Hasta 21.5.0 vivía en
 * `providers/<proveedor>.json`; desde 21.6.0, en `providers/<proveedor>@<cuenta>.json`,
 * y lo que había era de la cuenta que la CLI tuviera iniciada: `default`. Se
 * mueve tal cual, con la cuenta anotada, sin perder la pausa vigente.
 */
export async function providerAccountMigration(root) {
  const directory = providersDirectory(root);
  if (!(await exists(directory))) return { targets: [], retirements: [] };
  const targets = [], retirements = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const match = /^([a-z0-9-]+)\.json$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const path = join(directory, entry.name);
    const next = `${match[1]}@${DEFAULT_ACCOUNT}.json`;
    if (await exists(join(directory, next))) throw new Error(t`PROVIDER-ACCOUNT-MIGRATION-CONFLICT: .Nilo/runtime/external/providers tiene ${entry.name} y ${next}; quita el que sobra`);
    const state = JSON.parse(await readFile(path, "utf8"));
    targets.push({ relative_path: `.Nilo/runtime/external/providers/${next}`, content: `${JSON.stringify({ ...state, account: DEFAULT_ACCOUNT }, null, 2)}\n` });
    retirements.push({ relative_path: `.Nilo/runtime/external/providers/${entry.name}`, path });
  }
  return { targets, retirements };
}
