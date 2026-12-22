import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Una carpeta de Codex propia de la prueba. El catálogo de modelos que Codex
 * guarda en la de quien corre las pruebas cambia solo: importarlo fija
 * `CODEX_HOME` a una vacía, y `codexCatalog` escribe el que la prueba necesita.
 */
const home = mkdtempSync(join(tmpdir(), "nilo-codex-home-"));
process.env.CODEX_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

let writes = 0;

/** Escribe el catálogo de Codex (`[{ slug, priority, visibility?, efforts?, upgrade? }]`, o el texto tal cual); `null` lo quita. */
export function codexCatalog(models) {
  const path = join(home, "models_cache.json");
  rmSync(path, { force: true });
  if (models === null) return;
  mkdirSync(home, { recursive: true });
  writeFileSync(path, typeof models === "string" ? models : JSON.stringify({ client_version: `0.0.${writes += 1}`, models: models.map(({ efforts, visibility = "list", ...entry }) => ({
    ...entry, visibility, ...(efforts ? { supported_reasoning_levels: efforts.map((effort) => ({ effort })) } : {}) })) }));
}
