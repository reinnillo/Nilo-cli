import test from "node:test";
import assert from "node:assert/strict";
import { containsSensitiveMaterial, sensitiveMaterial } from "#core/untrusted-text";
import { sensitiveContent, sensitiveContentDetail } from "#hub/hub";

test("el detector identifica la regla y la ruta sin devolver material sensible", () => {
  for (const [rule, value] of [["private-key", "-----BEGIN RSA PRIVATE KEY-----"], ["assignment", "token=abcdefghij"],
    ["connection-string", "postgres://admin:abcdefghij@db/app"], ["aws-key", "AKIAABCDEFGHIJKLMNOP"]]) {
    assert.deepEqual(sensitiveMaterial(value, "campo"), { rule, path: "campo" });
    assert.equal(containsSensitiveMaterial(value), true);
    const text = JSON.stringify({ nodes: [{ detail: value }] });
    assert.deepEqual(sensitiveContentDetail(text), { rule, path: "nodes[0].detail" });
    assert.equal(sensitiveContent(text), true);
  }
  assert.deepEqual(sensitiveContentDetail(JSON.stringify({ nodes: [{ password: "abcdefghij" }] })), { rule: "assignment", path: "nodes[0].password" });
  assert.equal(sensitiveMaterial("normal"), null);
  assert.equal(containsSensitiveMaterial("normal"), false);
  assert.equal(sensitiveContentDetail("no es JSON: token=abcdefghij").path, "$");
});
