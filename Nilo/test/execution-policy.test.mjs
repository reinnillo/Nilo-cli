import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "#core/json";
import { verifyAuthorityGrant, verifySignedEnvelope } from "#governance/approval-authority";
import { confinedPath } from "#core/paths";
import { requiredQualityCategories, validationEvidenceIdentity } from "#quality/quality";

test("grant authenticity, expiration and revocation fail closed", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grant = { id: "grant-1", not_before: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", target: "staging" };
  const envelope = { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
  const authority = { publicKey, now: Date.parse("2026-01-15T00:00:00Z") };
  assert.equal(verifyAuthorityGrant(envelope, authority).target, "staging");
  assert.throws(() => verifyAuthorityGrant({ ...envelope, grant: { ...grant, target: "production" } }, authority), /SIGNATURE/);
  assert.throws(() => verifyAuthorityGrant(envelope, { ...authority, revokedIds: [grant.id] }), /REVOKED/);
  assert.throws(() => verifyAuthorityGrant(envelope, { ...authority, now: Date.parse(grant.expires_at) }), /EXPIRED/);
  assert.throws(() => verifyAuthorityGrant(envelope), /AUTHORITY/);
});

test("a signed envelope outlives its window but not a revocation or a forged body", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grant = { id: "record-1", not_before: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", finding_id: "F-1" };
  const envelope = { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") };
  const later = { publicKey, now: Date.parse("2027-01-01T00:00:00Z") };
  assert.throws(() => verifyAuthorityGrant(envelope, later), /EXPIRED/);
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

test("auth and data require security and integration even when lint exists", () => {
  assert.deepEqual(requiredQualityCategories(["authentication-authorization"], "high"), ["e2e", "integration", "security", "unit"]);
  assert.deepEqual(requiredQualityCategories(["data"], "critical"), ["integration", "security", "unit"]);
  assert.deepEqual(requiredQualityCategories(["local-code"], "docs"), []);
});

test("same diff after rebase and changed execution inputs invalidate evidence", () => {
  const validation = { command: "node test.mjs", surface_fingerprint: "same-diff", dependency_fingerprint: "same-manifest" };
  const context = { work_item_id: "UNIT", head: { commit_sha: "before", tree_sha: "tree1" } };
  const original = validationEvidenceIdentity(context, validation).sha256;
  assert.notEqual(validationEvidenceIdentity({ ...context, head: { commit_sha: "after", tree_sha: "tree2" } }, validation).sha256, original);
  assert.notEqual(validationEvidenceIdentity({ ...context, evidence_context: { execution_binding: "dirty-helper" } }, validation).sha256, original);
});
