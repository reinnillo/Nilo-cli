import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scmFor } from "#core/scm";
import { readCodeRun } from "#execution/code-run";
import { commandCause, commandKind } from "#execution/command-kind";
import { FAILURE_CAUSES, classifyAudit, recoveryFor } from "#execution/failure-taxonomy";
import { routingAggregates } from "#execution/routing-trace";
import { FAIL_CHECK, UNIT, auditarBloque, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";

/**
 * FC1, 1.6.1: cada entrega reprobada dice por qué falló. La causa la pone quien
 * escribe el fallo; no cambia el veredicto ni su recuperación.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-causes-${process.pid}`);

async function carpeta(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-causas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}

test("el tipo de un comando sale de su programa o del script que nombra, y no se adivina (FC1)", async (t) => {
  const root = await carpeta(t);
  await mkdir(join(root, "panel"));
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run", verificar: "tsc --noEmit", todo: "npm run verificar && npm test", check: "node scripts/check.mjs",
    "lint:css": "node tools/estilos.mjs", dos: "eslint . && prettier --check .", bucle: "npm run bucle" } }));
  await writeFile(join(root, "panel", "package.json"), JSON.stringify({ scripts: { test: "vite build" } }));
  const cases = { test: ["npm test", "npm run test -- pagos", "pytest -q", "python3 -m pytest -p no:cacheprovider", "env PYTHONPATH=api python3 -m unittest discover", "node --test test/a.test.mjs",
    "npx vitest run", "./node_modules/.bin/vitest run", "docker compose exec -T api pytest -q", "timeout 60 pytest", "go test ./...", "npm exec -- vitest run"],
  typecheck: ["npm run verificar", "npx tsc --noEmit", "cargo check"], lint: ["npm run lint:css", "npm run dos", "npx depcruise src"], build: ["npm --prefix panel test", "npm --prefix=panel test", "npx vite build", "npm run build"],
  null: ["npm run todo", "npm run check", "npm run bucle", "grep eslint package.json", "curl -f http://localhost", "node tests/pytest.mjs", "bash build.sh", "npm ls eslint", "npm"] };
  for (const [kind, commands] of Object.entries(cases)) for (const command of commands) assert.equal(String(await commandKind(command.split(" "), root)), kind, command);
});

test("la causa de un comando distingue no arrancar de fallar, y la categoría declarada manda (FC1)", async (t) => {
  const cwd = await carpeta(t);
  const cause = (command, result, category) => commandCause({ argv: command.split(" "), exit_code: 1, ...result }, { cwd, category });
  assert.equal(await cause("pytest", {}), "test");
  assert.equal(await cause("pytest", { exit_code: 127 }), "command-unavailable");
  assert.equal(await cause("pytest", { exit_code: -1, started: false }), "command-unavailable");
  assert.equal(await cause("pytest", { exit_code: -1 }), "test", "un proceso interrumpido sí arrancó");
  assert.equal(await cause("pytest", { exit_code: -1, timed_out: true }, "unit"), "command-timeout", "lo que cortó Nilo no dice qué falló (RC1, 1.8.0)");
  assert.equal(await cause("bash comprobar.sh", {}), "command");
  assert.equal(await cause("bash comprobar.sh", {}, "typecheck"), "typecheck");
});

test("las causas no cambian la clase ni la recuperación, y un rojo previo, repetido o de la base no cuenta (FC1)", () => {
  const classify = (options) => classifyAudit({ result: "FAIL", blocked: false, failures: [], commands: [], verification: { ok: true }, ...options });
  for (const cause of FAILURE_CAUSES) {
    const classification = classify({ failures: [{ check: "x", cause }] });
    const without = classify({ failures: [{ check: "x" }] });
    assert.deepEqual(classification.causes, [cause]);
    assert.deepEqual({ ...classification, causes: [] }, without);
    assert.deepEqual(recoveryFor(classification, { round: 1, maxRounds: 3 }), recoveryFor(without, { round: 1, maxRounds: 3 }));
  }
  const red = { exit_code: 1, cause: "test" };
  assert.deepEqual(classify({ failures: [{ cause: "criterion" }], commands: [red, { ...red, cause: "build", attempt: 2 }, { ...red, cause: "lint", against: "base" }] }).causes, ["criterion", "test"]);
  assert.deepEqual(classify({ failures: [{ cause: "finding" }], commands: [red], acceptanceComparison: { status: "PREEXISTENTE" } }).causes, ["finding"]);
});

test("cada auditoría reprobada guarda su causa, y las métricas la cuentan por versión; un run anterior queda sin-causa (FC1)", async (t) => {
  const parent = await carpeta(t);
  const audited = async (name, { stderr = "", exitCode = 1, started, checks } = {}) => {
    const root = await proyecto(parent, name);
    await entregar(root);
    await auditarBloque(root, { ...(checks ? { checks } : {}), runCommand: async ({ against } = {}) => ({ exit_code: against === "base" ? 0 : exitCode, started, stdout: "", stderr,
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null }) });
    return readCodeRun(root, UNIT);
  };
  const runs = await Promise.all([audited("comando"), audited("ausente", { exitCode: 127 }), audited("criterio", { exitCode: 0, checks: [FAIL_CHECK] })]);
  const causesOf = (run) => run.rounds[0].audit.classification.causes;
  assert.deepEqual(runs.map(causesOf), [["command"], ["command-unavailable"], ["criterion"]]);
  assert.deepEqual(runs.map((run) => run.rounds[0].audit.failures.every((failure) => FAILURE_CAUSES.includes(failure.cause))), [true, true, true]);
  const old = structuredClone(runs[0]);
  delete old.rounds[0].audit.classification.causes;
  old.nilo_version = "5.5.0";
  const metrics = routingAggregates({ documents: [...runs, old], items: [] });
  assert.deepEqual(metrics.failures_by_cause, { command: 1, "command-unavailable": 1, criterion: 1, "sin-causa": 1 });
  assert.deepEqual(metrics.by_release["5.5.0"].failures_by_cause, { "sin-causa": 1 });
});

test("un commit sin nada que guardar se distingue del que rechaza un hook (FC1)", async (t) => {
  const root = await carpeta(t);
  for (const args of [["init", "-q"], ["config", "user.email", "a@b.c"], ["config", "user.name", "a"], ["config", "core.autocrlf", "false"]]) gitIn(root, args);
  await writeFile(join(root, "a.txt"), "uno\n");
  const scm = scmFor(root);
  assert.equal((await scm.commitPaths(["a.txt"], ["uno"])).exit_code, 0);
  const empty = await scm.commitPaths(["a.txt"], ["nada"]);
  assert.deepEqual([empty.sha, empty.empty], [null, true]);
  await writeFile(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho no pasa >&2\nexit 1\n", { mode: 0o755 });
  await writeFile(join(root, "a.txt"), "dos\n");
  const rejected = await scm.commitPaths(["a.txt"], ["dos"]);
  assert.deepEqual([rejected.sha, rejected.empty], [null, undefined]);
});
