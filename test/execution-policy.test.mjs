import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256 } from "#core/json";
import { verifySignedEnvelope } from "#governance/approval-authority";
import { confinedPath } from "#core/paths";
import { operationFromCommand } from "#execution/execution";
import { resolveExecutable } from "#core/system";

test("a signed envelope outlives its window but not a revocation or a forged body", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grant = { id: "record-1", not_before: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", finding_id: "F-1" };
  const envelope = { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
  const later = { publicKey, now: Date.parse("2027-01-01T00:00:00Z") };
  assert.equal(verifySignedEnvelope(envelope, later).finding_id, "F-1");
  assert.throws(() => verifySignedEnvelope({ ...envelope, grant: { ...grant, finding_id: "F-2" } }, later), /SIGNATURE/);
  assert.throws(() => verifySignedEnvelope(envelope, { ...later, revokedIds: [grant.id] }), /REVOKED/);
  assert.throws(() => verifySignedEnvelope(envelope), /AUTHORITY/);
});

test("confinement rejects a symlink into another directory", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-confinement-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "workspace"); const outside = join(parent, "outside");
  await mkdir(root); await mkdir(outside); await writeFile(join(outside, "secret"), "fixture");
  await symlink(outside, join(root, "escape"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(confinedPath(root, "escape/secret"), /SYMLINK-ESCAPE/);
  assert.equal(await confinedPath(root, "."), root);
});

test("los ejecutables relativos se ligan a la carpeta de ejecución, también en un árbol aislado", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-ejecutable-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "proyecto");
  const tree = join(parent, "arbol");
  for (const base of [root, tree]) {
    await mkdir(join(base, "sub", "venv", "bin"), { recursive: true });
    await writeFile(join(base, "sub", "venv", "bin", "tool"), base);
  }
  for (const base of [root, tree]) {
    const operation = await operationFromCommand(base, "acceptance", "venv/bin/tool --version", { cwd: "sub" });
    assert.equal(operation.executable, join(base, "sub", "venv", "bin", "tool"));
    assert.equal(operation.executable_sha256, sha256(base));
    if (process.platform === "win32") {
      const windows = await operationFromCommand(base, "acceptance", "venv\\bin\\tool --version", { cwd: "sub" });
      assert.equal(windows.executable, operation.executable);
    }
  }
  await assert.rejects(resolveExecutable("venv/bin/tool"), /base/i);
  await assert.rejects(operationFromCommand(tree, "acceptance", "ausente/bin/tool --version", { cwd: "sub" }), /ejecutable relativo.*no encontrad/i);
});
