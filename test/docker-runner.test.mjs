import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildDockerInvocation, createDockerQualityRunner, gitBinding } from "../src/execution.mjs";

const digest = "a".repeat(64);
const config = { execution: { runners: { docker: { enabled: true, executable: "docker", image: `harness-test@sha256:${digest}`,
  user: "65534:65534", cpus: 2, memory_mb: 1024, pids: 128, tmpfs_mb: 32, workspace_read_only: true,
  rootfs_read_only: true, no_new_privileges: true, cap_drop_all: true } } } };
const operation = { requested_executable: "npm.cmd", executable: "C:/host/npm.cmd", args: ["test"], cwd: "packages/core", network_policy: "deny" };

test("Docker runner construye argv sin shell, red y privilegios", () => {
  const invocation = buildDockerInvocation(config, operation, "C:/workspace/project");
  assert.equal(invocation.shell, false);
  assert.deepEqual(invocation.args.slice(0, 6), ["run", "--rm", "--network", "none", "--read-only", "--cap-drop"]);
  for (const required of ["ALL", "no-new-privileges", "--pids-limit", "--memory", "--cpus", "--user", "--mount", "--tmpfs", "--workdir"]) {
    assert.ok(invocation.args.includes(required), required);
  }
  assert.equal(invocation.args.at(-2), "npm");
  assert.equal(invocation.args.at(-1), "test");
});

test("Docker adapter sólo usa imagen local pinned y emite recibo verificable", async () => {
  const calls = [];
  const runner = createDockerQualityRunner(config, { invoke: async (executable, args, options) => {
    calls.push({ executable, args, options });
    const now = new Date().toISOString();
    return calls.length === 1
      ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now };
  } });
  const result = await runner.run(operation, "C:/workspace/project");
  assert.deepEqual(calls[0].args.slice(0, 3), ["image", "inspect", "--format"]);
  assert.equal(calls.some((entry) => entry.args.includes("pull")), false);
  assert.equal(result.enforcement.network, "none");
  assert.equal(result.enforcement.verified_local_image, true);
  assert.equal(result.enforcement.shell, false);
  assert.equal(result.enforcement.workspace_read_only, true);
  assert.match(result.enforcement.invocation_sha256, /^[a-f0-9]{64}$/);
});

test("Docker adapter falla cerrado si la imagen pinned no está local", async () => {
  let calls = 0;
  const runner = createDockerQualityRunner(config, { invoke: async () => { calls += 1; return { exit_code: 1, stdout: "", stderr: "missing" }; } });
  await assert.rejects(runner.run(operation, "C:/workspace/project"), /LOCAL-PINNED-IMAGE-UNAVAILABLE/);
  assert.equal(calls, 1);
});

test("binding ignora sólo artefactos runtime generados y conserva cambios de producto", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".harness"));
  await writeFile(join(root, ".harness", "CURRENT.json"), "{}\n");
  await writeFile(join(root, ".harness", "HANDOFF.md"), "initial\n");
  await writeFile(join(root, ".harness", "context.lock.json"), "{}\n");
  await writeFile(join(root, "product.txt"), "initial\n");
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git(["init"]); git(["config", "user.email", "harness@example.invalid"]); git(["config", "user.name", "Harness Test"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const before = gitBinding(root);
  await writeFile(join(root, ".harness", "CURRENT.json"), "{\"updated\":true}\n");
  await writeFile(join(root, ".harness", "HANDOFF.md"), "generated\n");
  await writeFile(join(root, ".harness", "context.lock.json"), "{\"updated\":true}\n");
  assert.equal(gitBinding(root).working_tree_sha256, before.working_tree_sha256);
  await writeFile(join(root, "product.txt"), "changed\n");
  assert.notEqual(gitBinding(root).working_tree_sha256, before.working_tree_sha256);
});
