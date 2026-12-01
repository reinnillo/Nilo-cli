import test from "node:test";
import assert from "node:assert/strict";
import { memoryReviewCandidates, memoryReviewDue, memoryReviewFingerprint } from "#knowledge/memory-review";

const entry = (name, description, body, paths = []) => ({ name, file: `${name}.md`, description, body,
  type: "project", sources: paths.map((path) => ({ path, sha256: "a".repeat(64) })) });

test("la selección reúne pares con contenido o fuentes cercanas, no afirma que sean equivalentes", () => {
  const entries = [
    entry("uno", "Despliegue de producción", "El servicio se despliega en Fly", ["deploy.mjs"]),
    entry("dos", "Destino del servicio", "El servicio se despliega en Fly", ["deploy.mjs"]),
    entry("tres", "Restricción de producción", "El servicio no se despliega en Fly", ["deploy.mjs"]),
    entry("cuatro", "Preferencia de interfaz", "Usar tipografía grande"),
  ];
  const result = memoryReviewCandidates(entries);
  assert.ok(result.pairs.some((pair) => pair.names.join(",") === "dos,uno"));
  assert.ok(result.pairs.some((pair) => pair.names.includes("tres")));
  assert.ok(result.pairs.every((pair) => !pair.names.includes("cuatro")));
  assert.ok(result.pairs.every((pair) => !Object.hasOwn(pair, "equivalent")));
});

test("la selección también encuentra términos cortos y textos no latinos", () => {
  const entries = [entry("uno", "Destino", "API Fly 機密情報"), entry("dos", "Servicio", "API Fly 機密情報")];
  assert.equal(memoryReviewCandidates(entries).pairs.length, 1);
});

test("el presupuesto limita el número de entradas y pares y declara la cobertura", () => {
  const entries = Array.from({ length: 10 }, (_, n) => entry(`entrada-${n}`, "Servicio compartido", "texto compartido"));
  const result = memoryReviewCandidates(entries, { maxEntries: 4, maxPairs: 2 });
  assert.equal(result.entries_total, 10);
  assert.equal(result.entries_examined, 4);
  assert.equal(result.pairs.length, 2);
  assert.equal(result.truncated, true);
  const next = memoryReviewCandidates(entries, { maxEntries: 4, maxPairs: 2, cursor: result.next_cursor });
  assert.ok(next.pairs.every((pair) => pair.names.every((name) => !result.examined_names.includes(name))));
});

test("la revisión vence por tiempo o cambios, con un intervalo mínimo incluso si la memoria cambia", () => {
  const original = [entry("uno", "Una entrada", "Contenido")];
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(memoryReviewDue(original, null, now).due, true);
  const prior = { reviewed_at: new Date(now).toISOString(), fingerprint: memoryReviewFingerprint(original), entries: 1 };
  assert.equal(memoryReviewDue(original, prior, now + 60_000).due, false);
  const changed = [entry("uno", "Una entrada", "Contenido nuevo")];
  assert.equal(memoryReviewDue(changed, prior, now + 60_000).due, false);
  assert.equal(memoryReviewDue(changed, prior, now + 3_600_000).reason, "changed");
  assert.equal(memoryReviewDue(original, prior, now + 86_400_000).reason, "periodic");
});
