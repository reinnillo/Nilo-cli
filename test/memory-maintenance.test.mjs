import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { memorySnapshot, readMemory, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { cancelMemoryReview, checkMemorySources, finishMemoryReview, prepareMemoryReview, restoreMemoryReview } from "#knowledge/memory-maintenance";
import { memoryMaintenanceStatus, pendingMemoryReview } from "#knowledge/memory-maintenance-status";
import { applyMemoryTransaction, recoverMemoryTransaction } from "#knowledge/memory-transaction";
import { sha256 } from "#core/json";
import { executableStep } from "#agents/relay";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { checkedNextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-memory-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("preparar revisión conserva originales fuera del índice y no repite una revisión pendiente", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "Se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly." });
  const index = await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8");
  const review = await prepareMemoryReview({ project: root });
  assert.equal(review.status, "awaiting_review");
  assert.equal(review.candidates.length, 1);
  assert.equal((await pendingMemoryReview(root)).id, review.id);
  assert.equal((await prepareMemoryReview({ project: root })).id, review.id);
  assert.equal(await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8"), index);
  assert.equal((await readFile(join(root, ".Nilo", "memory", "primero.md"), "utf8")).includes("Fly"), true);
});

test("sin pares, la revisión termina y registra que no hubo coste de agente conocido", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "unico", description: "Una memoria", body: "Contenido" });
  const result = await prepareMemoryReview({ project: root });
  assert.equal(result.status, "completed");
  assert.equal(result.candidates.length, 0);
  assert.equal(result.usage.tokens, null);
  assert.equal(await pendingMemoryReview(root), null);
});

test("el informe mide el índice real incluso si difiere de la vista derivada", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "unico", description: "Una memoria", body: "Contenido" });
  await writeFile(join(root, ".Nilo", "memory", "MEMORY.md"), "editado\n");
  const result = await prepareMemoryReview({ project: root });
  assert.equal(result.index_before.bytes, Buffer.byteLength("editado\n"));
  assert.equal(result.index_before.lines, 1);
  assert.notEqual(result.index_budget_before.chars, result.index_before.bytes);
});

test("una memoria demasiado grande se informa como no revisada en lugar de enviar un contexto truncado", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: `El servicio se despliega en Fly. ${"dato ".repeat(6000)}` });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly." });
  const review = await prepareMemoryReview({ project: root });
  assert.equal(review.candidates.length, 0);
  assert.ok(review.coverage.skipped_pairs > 0);
  assert.equal(review.coverage.skipped_reasons.oversize, 1);
  assert.equal(review.coverage.truncated, true);
  assert.equal(review.originals.length, 0);
});

test("una memoria nativa con material sensible no se envía al agente ni se fusiona", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  const directory = join(root, ".Nilo", "memory");
  await writeFile(join(directory, "segundo.md"), "---\nname: segundo\ndescription: Servicio desplegado\ntype: project\n---\n\nEl servicio se despliega en Fly.\npassword=supersecreto123\n");
  await syncMemoryIndex({ project: root });
  const review = await prepareMemoryReview({ project: root });
  assert.equal(review.candidates.length, 0);
  assert.equal(JSON.stringify(review).includes("supersecreto123"), false);
  // Desde 1.8.2 (ME1) ni siquiera sale como vecina: está retenida hasta que se le quite el secreto.
  assert.equal(review.coverage.skipped_pairs, 0);
});

test("el mantenimiento se propone cuando vence y no se repite hasta que cambie o pase el intervalo", async (t) => {
  const root = await fixture(t);
  const start = Date.parse("2026-12-01T12:00:00Z");
  await writeMemory({ project: root, name: "unico", description: "Una memoria", body: "Contenido" });
  assert.equal((await memoryMaintenanceStatus(root, { now: start })).step.command, "nilo memory:review");
  await prepareMemoryReview({ project: root, now: () => new Date(start) });
  assert.equal(await memoryMaintenanceStatus(root, { now: start + 60_000 }), null);
  assert.equal((await memoryMaintenanceStatus(root, { now: start + 86_400_000 })).step.command, "nilo memory:review");
});

test("la comprobación de fuentes se limita a una por hora y un cambio nuevo dispara revisión", async (t) => {
  const root = await fixture(t);
  const start = Date.parse("2026-12-01T12:00:00Z");
  await writeFile(join(root, "fuente.txt"), "antes");
  await writeMemory({ project: root, name: "unico", description: "Una memoria", body: "Contenido", paths: ["fuente.txt"] });
  await prepareMemoryReview({ project: root, now: () => new Date(start) });
  await writeFile(join(root, "fuente.txt"), "después");
  assert.equal(await memoryMaintenanceStatus(root, { now: start + 60_000 }), null);
  assert.equal((await memoryMaintenanceStatus(root, { now: start + 3_600_000 })).step.command, "nilo memory:review:check");
  await checkMemorySources({ project: root, now: () => new Date(start + 3_600_000) });
  assert.equal((await memoryMaintenanceStatus(root, { now: start + 3_600_000 })).step.command, "nilo memory:review");
  await prepareMemoryReview({ project: root, now: () => new Date(start + 3_600_000) });
  await checkMemorySources({ project: root, now: () => new Date(start + 7_200_000) });
  assert.equal(await memoryMaintenanceStatus(root, { now: start + 7_200_000 }), null, "la misma fuente no provoca revisiones indefinidas");
});

test("la CLI prepara, recibe el juicio del agente y restaura, incluso sin units abiertas", async (t) => {
  const root = await fixture(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Memoria", scm: "none" }));
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas." });
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8" }));
  const initial = await memoryMaintenanceStatus(root);
  assert.equal(executableStep({ open_units: 0, next: initial.step }).ok, true);
  const decision = await checkedNextAction({ project: root });
  assert.equal(decision.next.command, "nilo memory:review");
  assert.equal(executableStep(decision).ok, true);
  assert.equal(executableStep({ open_units: 0, next: { command: "nilo work:list" } }).ok, false);
  const review = run("memory:review");
  assert.ok(review.originals.every((original) => typeof original.text === "string" && !Object.hasOwn(original, "body")));
  const pending = await memoryMaintenanceStatus(root);
  assert.match(pending.step.command, /^nilo memory:review:finish/);
  const draft = join(root, ".Nilo", "runtime", "planning", "memory-review-response.json");
  await mkdir(join(root, ".Nilo", "runtime", "planning"), { recursive: true });
  await writeFile(draft, JSON.stringify({ review_id: review.id, reviews: [{ names: review.candidates[0].names,
    decision: "merge", reason: "Mismo destino, con una condición adicional" }] }));
  const finished = run("memory:review:finish", "--response", draft);
  assert.equal(finished.merges.length, 1);
  assert.equal(run("memory:review:history").reviews[0].id, review.id);
  assert.equal(run("memory:review:show", "--id", review.id).merges.length, 1);
  assert.equal(run("memory:review:restore", "--id", review.id).status, "restored");
});

test("una revisión pendiente no desplaza una unit ejecutable", async (t) => {
  const root = await fixture(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Memoria", scm: "none" }));
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas." });
  assert.equal((await prepareMemoryReview({ project: root })).status, "awaiting_review");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-MEMORIA", goal: "Documentar el servicio", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const decision = await checkedNextAction({ project: root });
  assert.notEqual(decision.next.maintenance, "memory");
  assert.notEqual(decision.next.command, "nilo memory:review");
});

test("una contradicción o duda no fusiona; la revisión exige juicio y explicación de cada par", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio no se despliega en Fly." });
  const review = await prepareMemoryReview({ project: root });
  const before = await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8");
  await assert.rejects(finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [] } }), /MEMORY-REVIEW-RESPONSE/);
  await assert.rejects(finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names,
    decision: "uncertain", reason: "password=supersecreto123" }] } }), /MEMORY-REVIEW-RESPONSE/);
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names,
    decision: "contradiction", reason: "Una memoria niega lo que dice la otra" }] } });
  assert.equal(result.status, "completed");
  assert.equal(result.merges.length, 0);
  assert.equal(result.doubts[0].decision, "contradiction");
  assert.equal(await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8"), before);
  assert.equal(await pendingMemoryReview(root), null);
});

test("no aplica un juicio basado en un original cambiado desde la preparación", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly." });
  const review = await prepareMemoryReview({ project: root });
  await writeFile(join(root, ".Nilo", "memory", "primero.md"), "cambiado externamente\n");
  await assert.rejects(finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names,
    decision: "merge", reason: "Mismo hecho" }] } }), /MEMORY-REVIEW-CHANGED/);
  assert.equal(await readFile(join(root, ".Nilo", "memory", "primero.md"), "utf8"), "cambiado externamente\n");
  assert.equal((await cancelMemoryReview({ project: root, id: review.id })).status, "cancelled");
  assert.equal(await pendingMemoryReview(root), null);
  assert.notEqual((await prepareMemoryReview({ project: root })).id, review.id);
});

test("una equivalencia revisada conserva las dos memorias y produce un índice coherente", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", core: true, description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", core: true, description: "Servicio desplegado", body: "El servicio se despliega en Fly, tras las pruebas." });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names,
    decision: "merge", reason: "Ambas describen el mismo destino; conservo la condición de las pruebas" }] } });
  assert.equal(result.merges.length, 1);
  const entries = await readMemory(root);
  assert.equal(entries.length, 1);
  assert.match(entries[0].description, /Destino del servicio/);
  assert.match(entries[0].description, /Servicio desplegado/);
  assert.match(entries[0].body, /tras las pruebas/);
  assert.match(entries[0].body, /se despliega en Fly/);
  assert.equal(result.index_after.lines, result.index_before.lines - 1);
  const restored = await restoreMemoryReview({ project: root, id: review.id });
  assert.equal(restored.status, "restored");
  const originals = await readMemory(root);
  assert.equal(originals.length, 2);
  for (const original of review.originals) {
    assert.equal(await readFile(join(root, ".Nilo", "memory", original.file), "utf8"), original.text);
  }
});

test("una fusión elimina párrafos idénticos sin perder detalles únicos", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly.\n\nUsa la región Bogotá." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly.\n\nSólo después de las pruebas." });
  const review = await prepareMemoryReview({ project: root });
  await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Un mismo despliegue con condiciones complementarias" }] } });
  const [entry] = await readMemory(root);
  assert.equal((entry.body.match(/El servicio se despliega en Fly\./g) ?? []).length, 1);
  assert.match(entry.body, /región Bogotá/);
  assert.match(entry.body, /después de las pruebas/);
});

test("una fuente alterada durante la revisión convierte la fusión en duda", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "fuente.txt"), "antes");
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly.", paths: ["fuente.txt"] });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas.", paths: ["fuente.txt"] });
  const review = await prepareMemoryReview({ project: root });
  await writeFile(join(root, "fuente.txt"), "después");
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo despliegue" }] } });
  assert.equal(result.merges.length, 0);
  assert.equal(result.doubts.length, 1);
  assert.equal(result.summary.sources_changed_during_review, 1);
  assert.equal((await readMemory(root)).length, 2);
});

test("una fusión conserva el tipo y reúne las fuentes verificadas", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "uno.txt"), "uno");
  await writeFile(join(root, "dos.txt"), "dos");
  await writeMemory({ project: root, name: "primero", description: "Preferencia del servicio", type: "feedback", body: "El servicio se despliega en Fly.", paths: ["uno.txt"] });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", type: "feedback", body: "El servicio se despliega en Fly tras las pruebas.", paths: ["dos.txt"] });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo despliegue" }] } });
  assert.equal(result.merges.length, 1);
  const [entry] = await readMemory(root);
  assert.equal(entry.type, "feedback");
  assert.deepEqual(entry.sources.map((source) => source.path).sort(), ["dos.txt", "uno.txt"]);
  assert.ok(entry.sources.every((source) => source.sha256));
});

test("una fuente que excede el presupuesto semántico impide fusionar", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "fuente.txt"), "x".repeat(25_000));
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly.", paths: ["fuente.txt"] });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas.", paths: ["fuente.txt"] });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo despliegue" }] } });
  assert.equal(result.merges.length, 0);
  assert.ok(result.summary.source_references_unchecked_during_review > 0);
  assert.equal((await readMemory(root)).length, 2);
});

test("el formato de proveedor se lee pero no se pierde ningún metadato no interpretado", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  const directory = join(root, ".Nilo", "memory");
  const native = "---\nname: segundo\ndescription: Servicio desplegado\ntype: project\ntags:\n  - conservar\n---\n\nEl servicio se despliega en Fly.\n";
  await writeFile(join(directory, "segundo.md"), native);
  await syncMemoryIndex({ project: root });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo destino" }] } });
  assert.equal(result.merges.length, 0);
  assert.equal(result.doubts.length, 1);
  assert.equal(await readFile(join(directory, "segundo.md"), "utf8"), native);
});

test("una muestra mixta informa fusiones, contradicciones, medidas reales y tokens desconocidos", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "despliegue-a", core: true, description: "Destino plataforma despliegue", body: "La plataforma despliega producción en Fly." });
  await writeMemory({ project: root, name: "despliegue-b", core: true, description: "Plataforma de producción", body: "La plataforma despliega producción en Fly.\n\nRequiere pruebas aprobadas." });
  await writeMemory({ project: root, name: "pagos-a", description: "Frecuencia facturación", type: "feedback", body: "La facturación semanal está habilitada." });
  await writeMemory({ project: root, name: "pagos-b", description: "Facturación y frecuencia", type: "feedback", body: "La facturación semanal está deshabilitada." });
  const review = await prepareMemoryReview({ project: root });
  const judgments = review.candidates.map(({ names }) => ({ names,
    decision: names.every((name) => name.startsWith("despliegue")) ? "merge" : names.every((name) => name.startsWith("pagos")) ? "contradiction" : "distinct",
    reason: "Evaluación de la muestra y sus detalles" }));
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: judgments } });
  assert.equal(result.summary.merges, 1);
  assert.equal(result.summary.doubts, 1);
  assert.equal(result.summary.entries_judged, 4);
  assert.ok(result.index_after.bytes < result.index_before.bytes);
  assert.ok(result.usage.processing_ms >= 0);
  assert.equal(result.usage.tokens, null);
  assert.equal(result.usage.cost, null);
  assert.equal((await readMemory(root)).filter((entry) => entry.type === "feedback").length, 2);
  t.diagnostic(`Muestra con juicios simulados: índice ${result.index_before.bytes} → ${result.index_after.bytes} bytes; procesamiento ${result.usage.processing_ms} ms; tokens desconocidos`);
});

test("restaurar no pisa una memoria editada después de la fusión", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly en producción." });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo servicio" }] } });
  const path = join(root, ".Nilo", "memory", result.merges[0].file);
  await writeFile(path, "cambio posterior\n");
  await assert.rejects(restoreMemoryReview({ project: root, id: review.id }), /MEMORY-REVIEW-CHANGED/);
  assert.equal(await readFile(path, "utf8"), "cambio posterior\n");
});

test("un original archivado alterado se rechaza antes de restaurar", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas." });
  const review = await prepareMemoryReview({ project: root });
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo destino" }] } });
  const path = join(root, ".Nilo", "runtime", "memory-maintenance", "reviews", `${review.id}.json`);
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.originals[0].text += "alterado";
  await writeFile(path, JSON.stringify(stored));
  await assert.rejects(restoreMemoryReview({ project: root, id: review.id }), /MEMORY-REVIEW-ARCHIVE-CORRUPT/);
  assert.equal((await readMemory(root)).length, 1);
  assert.equal((await readFile(join(root, ".Nilo", "memory", result.merges[0].file), "utf8")).includes("alterado"), false);
});

test("una interrupción entre movimientos se revierte con el índice coherente", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio usa Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Despliegue", body: "Se usa Fly." });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const second = await readFile(join(directory, "segundo.md"), "utf8");
  const index = await readFile(join(directory, "MEMORY.md"), "utf8");
  const plan = { id: "test-interrupcion", inputs: [{ file: "primero.md", sha256: sha256(first) },
    { file: "segundo.md", sha256: sha256(second) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: () => { throw new Error("interrupción simulada"); }, rollbackOnError: false }), /interrupción simulada/);
  assert.equal((await readMemory(root)).length, 2, "la siguiente lectura recupera la transacción");
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), first);
  assert.equal(await readFile(join(directory, "segundo.md"), "utf8"), second);
  assert.equal(await readFile(join(directory, "MEMORY.md"), "utf8"), index);
});

test("una interrupción después de instalar resultados termina la transacción con el índice coherente", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const index = await readFile(join(directory, "MEMORY.md"), "utf8");
  const plan = { id: "test-salida", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first.replace("Fly", "Render") } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterOutput: () => { throw new Error("interrupción"); }, rollbackOnError: false }), /interrupción/);
  assert.equal((await readMemory(root)).length, 1);
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), first.replace("Fly", "Render"));
  assert.equal(await readFile(join(directory, "MEMORY.md"), "utf8"), index);
});

test("una interrupción entre una salida y el índice termina ambas sin borrar la salida", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-parcial", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first.replace("Fly", "Render") } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterInstall: () => { throw new Error("interrupción"); }, rollbackOnError: false }), /interrupción/);
  assert.match((await memorySnapshot(root)).context, /^1 entrada /m);
  assert.deepEqual((await readMemory(root)).map((entry) => entry.name), ["primero"]);
  assert.match(await readFile(join(directory, "primero.md"), "utf8"), /Render/);
});

test("tras completar una transacción interrumpida se cierra la misma revisión sin volver a fusionar", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly." });
  const review = await prepareMemoryReview({ project: root });
  const [first, second] = review.candidates[0].names.map((name) => review.originals.find((entry) => entry.name === name));
  const judgments = [{ names: review.candidates[0].names, decision: "merge", reason: "Mismo hecho" }];
  const txId = "test-review-recovery";
  const saved = { ...review, status: "applying", transaction_id: txId, judgments, extra_doubts: [],
    source_verification: { changed: [], unchecked: 0 }, planned_merges: [{ names: judgments[0].names, file: first.file, sha256: first.sha256, reason: judgments[0].reason }] };
  const path = join(root, ".Nilo", "runtime", "memory-maintenance", "reviews", `${review.id}.json`);
  await writeFile(path, JSON.stringify(saved));
  const plan = { id: txId, inputs: [{ file: first.file, sha256: first.sha256 }, { file: second.file, sha256: second.sha256 }], output: { file: first.file, text: first.text } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterInstall: () => { throw new Error("interrupción"); }, rollbackOnError: false }), /interrupción/);
  const result = await finishMemoryReview({ project: root, response: { review_id: review.id, reviews: judgments } });
  assert.equal(result.status, "completed");
  assert.equal(result.merges.length, 1);
  assert.equal((await readMemory(root)).length, 1);
  await memorySnapshot(root);
});

test("next sólo propone la recuperación interrumpida y no modifica la memoria al consultarlo", async (t) => {
  const root = await fixture(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Memoria", scm: "none" }));
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-next", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: () => { throw new Error("interrupción"); }, rollbackOnError: false }), /interrupción/);
  const decision = await checkedNextAction({ project: root });
  assert.equal(decision.next.command, "nilo memory:recover");
  await assert.rejects(readFile(join(directory, "primero.md")), { code: "ENOENT" });
  const output = JSON.parse(execFileSync(process.execPath, [CLI, "memory:recover", "--project", root], { encoding: "utf8" }));
  assert.equal(output.status, "rolled_back");
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), first);
});

test("la recuperación no pisa una escritura ajena aparecida durante la transacción", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-colision", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: async () => {
    await writeFile(join(directory, "primero.md"), "escritura ajena\n"); throw new Error("interrupción simulada");
  }, rollbackOnError: false }), /interrupción simulada/);
  await assert.rejects(recoverMemoryTransaction(root), /MEMORY-RECOVERY-CONFLICT/);
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), "escritura ajena\n");
});

test("un índice modificado durante la fusión se conserva y la operación se revierte", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-indice", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: async (file) => {
    if (file === "primero.md") await writeFile(join(directory, "MEMORY.md"), "índice ajeno\n");
  } }), /MEMORY-REVIEW-CHANGED/);
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), first);
  assert.equal(await readFile(join(directory, "MEMORY.md"), "utf8"), "índice ajeno\n");
});

test("si un escritor cambia un original tras instalar una salida, se conserva y se informa el conflicto", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-handle", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterOutput: async () => {
    await writeFile(join(root, ".Nilo", "runtime", "memory-maintenance", "transactions", plan.id, "primero.md"), "escritura retenida\n");
  } }), /MEMORY-RECOVERY-CONFLICT/);
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "memory-maintenance", "transactions", plan.id, "primero.md"), "utf8"), "escritura retenida\n");
  await assert.rejects(memorySnapshot(root), /MEMORY-RECOVERY-CONFLICT/);
});

test("una entrada externa creada durante la fusión se conserva y evita confirmar un índice incompleto", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-entrada-ajena", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterOutput: async () => {
    await writeFile(join(directory, "ajena.md"), "entrada ajena\n");
  } }), /MEMORY-RECOVERY-CONFLICT/);
  assert.equal(await readFile(join(directory, "ajena.md"), "utf8"), "entrada ajena\n");
  await assert.rejects(memorySnapshot(root), /MEMORY-RECOVERY-CONFLICT/);
});

test("un original cambiado antes de instalar salidas se recupera y actualiza el índice", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  const plan = { id: "test-original", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: async (file) => {
    if (file === "primero.md") {
      await writeFile(join(root, ".Nilo", "runtime", "memory-maintenance", "transactions", plan.id, file), "escritura retenida\n");
      throw new Error("interrupción");
    }
  } }), /interrupción/);
  assert.equal(await readFile(join(directory, "primero.md"), "utf8"), "escritura retenida\n");
  await memorySnapshot(root);
  assert.match(JSON.stringify(await readMemory(root)), /escritura retenida/);
});

test("una escritura de Nilo concurrente espera la transacción y conserva ambos cambios", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "primero", description: "Destino", body: "Fly" });
  const directory = join(root, ".Nilo", "memory");
  const first = await readFile(join(directory, "primero.md"), "utf8");
  let release; let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const moved = new Promise((resolve) => { entered = resolve; });
  const plan = { id: "test-lock", inputs: [{ file: "primero.md", sha256: sha256(first) }], output: { file: "primero.md", text: first.replace("Fly", "Render") } };
  const transaction = applyMemoryTransaction(root, plan, { afterMove: async (file) => { if (file === "primero.md") { entered(); await gate; } } });
  await moved;
  const concurrent = writeMemory({ project: root, name: "segundo", description: "Pruebas", body: "node --test" });
  release();
  await Promise.all([transaction, concurrent]);
  assert.match((await memorySnapshot(root)).context, /^2 entradas /m);
  assert.deepEqual((await readMemory(root)).map((entry) => entry.name), ["primero", "segundo"]);
  assert.match(await readFile(join(directory, "primero.md"), "utf8"), /Render/);
});
