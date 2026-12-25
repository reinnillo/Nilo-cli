import test from "node:test";
import assert from "node:assert/strict";
import { memoryReviewCandidates, memoryReviewDue, memoryReviewFingerprint, rememberJudged } from "#knowledge/memory-review";

const entry = (name, description, body, { sha = name, mtime = 0 } = {}) => ({ name, file: `${name}.md`, description, body,
  type: "project", sources: [], sha256: sha, mtime_ms: mtime });

/** Vecinas fijas, como las daría el índice: nombre → [[vecina, parecido]]. */
const fixed = (map) => async (item) => (map[item.name] ?? []).map(([name, similarity]) => ({ name, similarity, shared_sources: [] }));

test("MEM4: los pares salen de las vecinas de cada entrada, una vez, los más parecidos primero, y no afirman equivalencia", async () => {
  const entries = ["alfa", "beta", "gamma", "zeta"].map((name) => entry(name, name, name));
  const result = await memoryReviewCandidates(entries, { neighbors: fixed({ alfa: [["zeta", 0.9]], zeta: [["alfa", 0.8]], beta: [["gamma", 0.6]] }) });
  assert.deepEqual(result.pairs.map((pair) => [pair.names.join(","), pair.score]), [["alfa,zeta", 0.9], ["beta,gamma", 0.6]]);
  assert.equal(result.entries_examined, 4);
  assert.equal(result.truncated, false);
  assert.ok(result.pairs.every((pair) => !Object.hasOwn(pair, "equivalent")));
});

test("MEM4: lo cambiado se examina primero y el cursor sólo avanza por lo examinado, hasta cubrir toda la memoria", async () => {
  const entries = Array.from({ length: 10 }, (_, n) => entry(`entrada-${n}`, "x", "x", { mtime: n === 8 ? 2_000 : 1_000 }));
  const first = await memoryReviewCandidates(entries, { neighbors: fixed({}), maxEntries: 4, since: new Date(1_500).toISOString() });
  assert.equal(first.entries_changed, 1);
  assert.equal(first.examined_names[0], "entrada-8");
  assert.equal(first.advanced, 3);
  assert.equal(first.truncated, true);
  const covered = new Set(first.examined_names);
  let cursor = first.next_cursor;
  while (covered.size < entries.length) {
    const next = await memoryReviewCandidates(entries, { neighbors: fixed({}), maxEntries: 4, cursor });
    next.examined_names.forEach((name) => covered.add(name));
    cursor = next.next_cursor;
  }
  assert.equal(covered.size, 10);
});

test("MEM4: el tope de pares no parte una entrada, y un par ya juzgado no vuelve mientras ninguna de las dos cambie", async () => {
  const entries = ["a", "b", "c", "d"].map((name) => entry(name, name, name));
  const neighbors = fixed({ a: [["b", 0.9], ["c", 0.8]], b: [["d", 0.7], ["c", 0.6]] });
  const limited = await memoryReviewCandidates(entries, { neighbors, maxPairs: 3 });
  assert.deepEqual(limited.examined_names, ["a"], "b traería dos pares más y no caben: espera a la pasada siguiente");
  assert.equal(limited.next_cursor, 1);
  const judged = rememberJudged({}, [{ names: ["b", "a"], sha256: ["a", "b"] }]);
  const again = await memoryReviewCandidates(entries, { neighbors, judged });
  assert.ok(!again.pairs.some((pair) => pair.names.join(",") === "a,b"));
  const changed = entries.map((item) => (item.name === "b" ? { ...item, sha256: "b2" } : item));
  assert.ok((await memoryReviewCandidates(changed, { neighbors, judged })).pairs.some((pair) => pair.names.join(",") === "a,b"));
  const many = rememberJudged({}, Array.from({ length: 5 }, (_, n) => ({ names: [`x${n}`, "y"], sha256: ["1", "2"] })), 3);
  assert.deepEqual(Object.keys(many).length, 3);
});

test("la revisión vence por tiempo o cambios, con un intervalo mínimo incluso si la memoria cambia", () => {
  const original = [entry("uno", "Una entrada", "Contenido", { sha: "1" })];
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(memoryReviewDue(original, null, now).due, true);
  const prior = { reviewed_at: new Date(now).toISOString(), fingerprint: memoryReviewFingerprint(original), entries: 1 };
  assert.equal(memoryReviewDue(original, prior, now + 60_000).due, false);
  const changed = [entry("uno", "Una entrada", "Contenido nuevo", { sha: "2" })];
  assert.equal(memoryReviewDue(changed, prior, now + 60_000).due, false);
  assert.equal(memoryReviewDue(changed, prior, now + 3_600_000).reason, "changed");
  assert.equal(memoryReviewDue(original, prior, now + 86_400_000).reason, "periodic");
});
