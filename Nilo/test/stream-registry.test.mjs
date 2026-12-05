import test from "node:test";
import assert from "node:assert/strict";
import { prepareStream } from "#work/stream-registry";

test("el origen conserva el resumen explícito del pedido", async () => {
  const result = await prepareStream(".", { id: "pedido", title: "Pedido", summary: "Resumen del pedido" },
    { summary: "Propósito de una initiative", registry: { streams: [] } });
  assert.equal(result.stream.origin.summary, "Resumen del pedido");
});
