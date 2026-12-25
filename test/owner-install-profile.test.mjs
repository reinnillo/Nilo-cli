import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { parseOwnerProfile, readProfileLevel, setOwnerProfile } from "#governance/owner-profile";

test("init deja identidad vacía privada y upgrade conserva un perfil confirmado", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-owner-install-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Propietario" }));
  const path = join(root, ".Nilo", "OWNER.md");
  const template = await readFile(path, "utf8");
  const { frontmatter } = parseOwnerProfile(template);
  for (const key of ["name", "email", "phone", "organization", "role", "location", "timezone"]) assert.equal(frontmatter[key], null);
  assert.deepEqual(frontmatter.links, {});
  assert.equal((await readProfileLevel("project", root)).state, "empty");
  assert.match(template, /privado/i);
  await setOwnerProfile({ project: root, scope: "project", fields: { name: "Andrea", email: "andrea@example.org" }, apply: true });
  const confirmed = await readFile(path, "utf8");
  await applyUpgrade({ project: root, apply: true });
  assert.equal(await readFile(path, "utf8"), confirmed);
  assert.equal((await readProfileLevel("project", root)).state, "confirmed");
});
