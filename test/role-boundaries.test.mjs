import test from "node:test";
import assert from "node:assert/strict";
import { renderRolePrompt, renderTemplate } from "#install/templates";

const context = { projectName: "Fronteras", date: "2026-12-14", docsRoot: ".Nilo/docs" };

test("explorer y hack declaran las dos preguntas y pasan al otro rol lo que le corresponde (EH1)", async () => {
  const explorer = await renderRolePrompt("explorer", context);
  const hack = await renderRolePrompt("hack", context);
  for (const prompt of [explorer, hack]) {
    assert.match(prompt, /what is there and in what state/);
    assert.match(prompt, /what could an attacker do/);
  }
  assert.match(explorer, /adversarial intent/);
  assert.match(explorer, /class: mejora/);
  assert.match(explorer, /action.*hack/);
  assert.match(hack, /[Cc]ite.*findings.*probes/);
  assert.match(hack, /without repeating the inventory/);
  assert.match(hack, /descriptive.*explorer/);
  assert.match(hack, /active test is authorized by the owner/, "la frontera no elimina la autorización");
});

test("ROLES y la guía de exploración explican la misma frontera y la clasificación que llega al hack (EH1)", async () => {
  for (const path of ["nilo/ROLES.md", "nilo/guides/explore.md"]) {
    const text = await renderTemplate(path, context);
    assert.match(text, /explorer.*what is there and in what state/);
    assert.match(text, /hack.*what could an attacker do/);
    assert.match(text, /class: mejora/);
    assert.match(text, /category: seguridad/);
    assert.match(text, /action.*hack/);
    assert.match(text, /without repeating the inventory/);
  }
});
