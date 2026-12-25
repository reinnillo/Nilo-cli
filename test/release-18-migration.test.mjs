import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade } from "#install/migrations";
import { validateProject } from "#validation/validate";
import { proyecto } from "./support/code-cycle.mjs";

/**
 * Migración a 18.0.0 (F2): la instalación ya no siembra plantillas de
 * documentos, así que `config.documentation` sale del config. Los documentos que
 * haya se quedan donde están, y una instalación anterior no gana la exploración
 * obligatoria: `next` se la propone.
 */
test("upgrade quita config.documentation, conserva los documentos y deja de obligar a explorar", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-release-18-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  const configPath = join(root, ".Nilo", "config.json");
  const before = JSON.parse(await readFile(configPath, "utf8"));
  const fields = { "https://app.example/status": ["ready"] };
  await writeFile(configPath, `${JSON.stringify({ ...before, exploration: { mandatory: true, http_fields: fields }, documentation: { profile: "standard", create_missing_only: true,
    required: [".Nilo/docs/PROJECT.md"] } }, null, 2)}\n`, "utf8");
  await mkdir(join(root, ".Nilo", "docs"), { recursive: true });
  await writeFile(join(root, ".Nilo", "docs", "PROJECT.md"), "# Lo que escribió el equipo\n", "utf8");

  await applyUpgrade({ project: root, apply: true });
  const after = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(after.documentation, undefined, "el perfil de plantillas sale");
  assert.deepEqual(after.exploration, { http_fields: fields }, "explorar se propone (EI1, 1.8.0): sale la obligación y se quedan los permisos de las sondas");
  assert.equal(await readFile(join(root, ".Nilo", "docs", "PROJECT.md"), "utf8"), "# Lo que escribió el equipo\n", "los documentos se quedan");
  const validated = await validateProject(root);
  assert.ok(!validated.errors.some((error) => /config-fields|docs-profile|docs-required|documentation/.test(error)), validated.errors.join("; "));
});
