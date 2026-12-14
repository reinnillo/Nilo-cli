import test from "node:test";
import assert from "node:assert/strict";
import { classifyAcceptance, classifyAudit, declaredFailureClass, recoveryFor } from "#execution/failure-taxonomy";

test("BA1: la atribución usa éxito o fallo del comando, sin interpretar códigos ni salidas", () => {
  for (const first of [1, 2, -1]) {
    for (const repeat of [1, 3, -1]) {
      assert.equal(classifyAcceptance({ exit_code: first }, { exit_code: repeat }, { exit_code: 0 }), "CAUSADO");
      for (const base of [1, 5, -1]) {
        assert.equal(classifyAcceptance({ exit_code: first }, { exit_code: repeat }, { exit_code: base }), "PREEXISTENTE");
      }
    }
    for (const base of [0, 1]) assert.equal(classifyAcceptance({ exit_code: first }, { exit_code: 0 }, { exit_code: base }), "INESTABLE");
  }
});

test("BA1: sólo la ejecución deriva INESTABLE; se retiene sin ronda ni debugger incluso con el presupuesto agotado", () => {
  assert.throws(() => declaredFailureClass([{ check: "prueba", status: "FAIL", failure_class: "INESTABLE" }]), /lo deriva el arnés/);
  const classification = classifyAudit({ result: "BLOCKED", blocked: true, failures: [], commands: [{ exit_code: 1 }, { exit_code: 0 }],
    acceptanceComparison: { status: "INESTABLE" } });
  assert.equal(classification.class, "INESTABLE");
  assert.equal(classification.origin, "derived");
  for (const round of [1, 3]) {
    const recovery = recoveryFor(classification, { round, maxRounds: 3 });
    assert.deepEqual([recovery.action, recovery.consumes_round, recovery.route], ["hold", false, "stabilization"]);
  }
});
