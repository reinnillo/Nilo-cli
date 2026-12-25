import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { IMPROVE_MAX_ROWS, shipmentProblems } from "#runtime/improve-format";

/** TL2 (1.8.0): lo que sale del equipo de un usuario es una lista cerrada, y no cabe nada más. */
const shipment = (change = {}) => ({ format: 1, id: randomUUID(), install: randomUUID(), day: "2026-12-25", nilo: "1.8.0", node: 22, system: "linux", arch: "x64", providers: ["claude"],
  rows: [{ nilo: "1.8.0", command: "work:update", code: "LOCK-BUSY", count: 3 }, { nilo: "1.7.5", command: "otro", code: "otro", count: 1 }], causes: [{ nilo: "1.8.0", cause: "test", count: 2 }], ...change });
const row = (change) => shipment({ rows: [{ nilo: "1.8.0", command: "next", code: "LOCK-BUSY", count: 1, ...change }] });

test("un envío con sus campos vale, también sin nada que contar", () => {
  assert.deepEqual(shipmentProblems(shipment()), []);
  assert.deepEqual(shipmentProblems(shipment({ rows: [], causes: [], providers: [] })), []);
});

test("un campo de más, de menos o con otra cosa se rechaza, sin repetir lo que traía", () => {
  const secret = "C:\\clientes\\acme clave=zanahoria";
  for (const [value, field] of [[{ ...shipment(), message: secret }, "(uno que sobra)"], [row({ detail: secret }), "rows"], [row({ code: secret }), "rows"], [row({ command: secret }), "rows"], [row({ command: "work:update --id ACME" }), "rows"], [row({ count: 0 }), "rows"], [row({ count: 1.5 }), "rows"], [row({ count: 1e9 }), "rows"],
    [shipment({ causes: [{ nilo: "1.8.0", cause: secret, count: 1 }] }), "causes"], [shipment({ providers: ["claude", "claude"] }), "providers"], [shipment({ providers: [secret] }), "providers"], [shipment({ system: secret }), "system"], [shipment({ arch: "mips" }), "arch"],
    [shipment({ node: "22" }), "node"], [shipment({ nilo: "1.8.0-acme" }), "nilo"], [shipment({ day: "2026-02-31" }), "day"], [shipment({ day: secret }), "day"], [shipment({ install: "yo@example.com" }), "install"], [shipment({ id: 7 }), "id"], [shipment({ format: 2 }), "format"],
    [shipment({ rows: Array.from({ length: IMPROVE_MAX_ROWS + 1 }, () => shipment().rows[0]) }), "rows"], [shipment({ rows: {} }), "rows"]]) {
    assert.deepEqual(shipmentProblems(value), [field]);
    assert.doesNotMatch(shipmentProblems(value).join(), /acme|zanahoria/i);
  }
  for (const value of [null, [], "x", 3, undefined]) assert.deepEqual(shipmentProblems(value), ["(todo)"]);
  for (const name of Object.keys(shipment())) { const { [name]: _, ...rest } = shipment(); assert.deepEqual(shipmentProblems(rest), [name]); }
});

test("quien recibe lo copia tal cual: no importa nada", async () => {
  assert.doesNotMatch(await readFile(new URL("../src/runtime/improve-format.mjs", import.meta.url), "utf8"), /^import|\bimport\(|\brequire\(/m);
});
