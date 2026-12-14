import test from "node:test";
import assert from "node:assert/strict";
import { renderRolePrompt, renderTemplate } from "#install/templates";

const context = { projectName: "Fronteras", date: "2026-12-14", docsRoot: ".Nilo/docs" };

test("explorer y hack declaran las dos preguntas y pasan al otro rol lo que le corresponde (EH1)", async () => {
  const explorer = await renderRolePrompt("explorer", context);
  const hack = await renderRolePrompt("hack", context);
  for (const prompt of [explorer, hack]) {
    assert.match(prompt, /qué hay y en qué estado/);
    assert.match(prompt, /qué podría hacer un atacante/);
  }
  assert.match(explorer, /intención adversaria/);
  assert.match(explorer, /class: mejora/);
  assert.match(explorer, /action.*hack/);
  assert.match(hack, /[Cc]ita.*hallazgos.*sondas/);
  assert.match(hack, /sin repetir el inventario/);
  assert.match(hack, /descriptivo.*explorer/);
  assert.match(hack, /prueba activa la autoriza el propietario/, "la frontera no elimina la autorización");
});

test("ROLES y la guía de exploración explican la misma frontera y la clasificación que llega al hack (EH1)", async () => {
  for (const path of ["nilo/ROLES.md", "nilo/guides/explore.md"]) {
    const text = await renderTemplate(path, context);
    assert.match(text, /explorer.*qué hay y en qué estado/);
    assert.match(text, /hack.*qué podría hacer un atacante/);
    assert.match(text, /class: mejora/);
    assert.match(text, /category: seguridad/);
    assert.match(text, /action.*hack/);
    assert.match(text, /sin repetir el inventario/);
  }
});
