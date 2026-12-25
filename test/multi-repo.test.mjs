import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { containingProject, resolveProject } from "#core/paths";
import { setOwnerProfile } from "#governance/owner-profile";
import { applyGitIdentity, gitIdentityBlockers } from "#install/git-identity";
import { claimWorkItem } from "#work/claims";
import { readCodeRun, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { writeDecision } from "#work/reservations";
import { getWorkItem } from "#work/work-items";
import { CODE_UNIT, PASS_CHECK, auditarBloque, delegar } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * U3 (16.0.0): una instalación por raíz de trabajo y units que escriben en los
 * repos que hay bajo ella. La frontera es la instalación (una instalación
 * anidada es otra), y el PASS hace un commit por unit y por repo, cada uno con
 * la cuenta Git de su repo.
 */

const FAKE_GH = fileURLToPath(new URL("./support/fake-gh.mjs", import.meta.url));
const CUENTAS = {
  trabajo: { login: "alex-work", name: "Alex Work", email: "alex@work.invalid", transport: "https" },
  personal: { login: "alex", name: "Alex", email: "alex@personal.invalid", transport: "ssh", ssh_key: "~/.ssh/id_personal" },
};

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function repo(root, name, remote) {
  const path = join(root, name);
  await mkdir(join(path, "src"), { recursive: true });
  await writeFile(join(path, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  git(path, ["init", "-q"]); git(path, ["config", "core.autocrlf", "false"]);
  git(path, ["remote", "add", "origin", remote]);
  git(path, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "add", "."]);
  git(path, ["-c", "user.name=Base", "-c", "user.email=base@e.invalid", "commit", "-q", "-m", "base"]);
  return path;
}

/** Una raíz sin git con dos repos de cuentas distintas bajo ella, instalada una sola vez. */
async function raiz(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-multi-repo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  Object.assign(process.env, { NILO_HOME: join(parent, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(parent, "global.gitconfig"),
    NILO_GH_PATH: FAKE_GH, FAKE_GH_TOKENS: JSON.stringify({ "alex-work": "gho_TOKEN_TRABAJO_1234567890" }) });
  const created = join(parent, "trabajo");
  await mkdir(created);
  const pagos = await repo(created, "pagos", "https://github.com/acme/pagos.git");
  const rrhh = await repo(created, "rrhh", "git@github.com:alex/rrhh.git");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Trabajo", scm: "none" }));
  const root = await resolveProject(created);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "pagos", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await setOwnerProfile({ project: root, scope: "user", field: "accounts", value: JSON.stringify(CUENTAS), apply: true });
  await setOwnerProfile({ project: root, scope: "user", field: "rules", value: JSON.stringify([
    { account: "trabajo", remote: "github.com/acme/*" }, { account: "personal", remote: "github.com/alex/*" }]), apply: true });
  return { root, pagos, rrhh };
}

const UNIT = "UNIT-DOS-REPOS";
const codeUnit = { ...CODE_UNIT, id: UNIT, title: "Alta de nómina con su cobro",
  scope: { read_paths: ["pagos/**", "rrhh/**"], write_paths: ["pagos/src/**", "rrhh/src/**"], forbidden_paths: [], max_files_changed: 5 },
  implementation_guidance: { ...CODE_UNIT.implementation_guidance, references: ["pagos/src/base.mjs", "rrhh/src/base.mjs"] } };

test("una unit escribe en dos repos bajo la instalación y el PASS hace un commit en cada uno, con la cuenta de cada repo", async (t) => {
  const { root, pagos, rrhh } = await raiz(t);
  // Una sesión que hizo cd a un repo anidado trabaja sobre la instalación de la raíz.
  assert.equal(await containingProject(join(rrhh, "src")), root);
  // Sin aplicar la identidad, cada repo dice la suya.
  const blockers = await gitIdentityBlockers(root);
  assert.deepEqual(blockers.map((entry) => [entry.code, entry.repository]).sort(), [["GIT-IDENTITY-MISMATCH", "pagos"], ["GIT-IDENTITY-MISMATCH", "rrhh"]]);
  const applied = await applyGitIdentity({ project: root, apply: true });
  assert.deepEqual(applied.repositories.map(({ repository, account }) => [repository, account]), [["pagos", "trabajo"], ["rrhh", "personal"]]);
  assert.deepEqual(await gitIdentityBlockers(root), []);

  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Dar de alta la nómina y su cobro en los dos servicios", kind: "code", risk: "medium",
    readSet: codeUnit.scope.read_paths, writeSet: codeUnit.scope.write_paths, acceptance: codeUnit.acceptance.checks,
    tests: [codeUnit.acceptance.test_command], codeUnit, assignedRole: "developer" });
  // Trabajo a medias de antes del run: algo pasó de un repo al otro, y cada uno ve sólo su mitad (FE1, 1.7.4).
  await rename(join(pagos, "src", "base.mjs"), join(rrhh, "src", "traido.mjs"));
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  for (const path of ["pagos/src/cobro.mjs", "rrhh/src/nomina.mjs"]) {
    // Dentro de la instalación: el gate la decide por la reserva de la unit, no por el límite.
    assert.doesNotMatch((await writeDecision(root, path)).reason, /WRITE-OUTSIDE-PROJECT/, path);
    await writeFile(join(root, path), "export const hecho = true;\n", "utf8");
  }
  await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-a", claimId: claim.claim_id,
    delegationId: await delegar(root, "dev-a", "developer", UNIT),
    response: { summary: "Alta de nómina y cobro", files_changed: ["pagos/src/cobro.mjs", "rrhh/src/nomina.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  const audit = await auditarBloque(root, { unit: UNIT, checks: [PASS_CHECK] });
  assert.equal(audit.verdict, "PASS");
  const { commits } = (await readCodeRun(root, UNIT)).rounds[0].audit.unit_commit;
  assert.deepEqual(commits.map(({ repository, paths }) => [repository, paths]),
    [["pagos", ["pagos/src/base.mjs", "pagos/src/cobro.mjs"]], ["rrhh", ["rrhh/src/nomina.mjs", "rrhh/src/traido.mjs"]]]);
  assert.equal(git(pagos, ["log", "-1", "--format=%an <%ae>|%s"]), "Alex Work <alex@work.invalid>|feat: Dar de alta la nómina y su cobro en los dos servicios");
  assert.equal(git(rrhh, ["log", "-1", "--format=%an <%ae>|%s"]), "Alex <alex@personal.invalid>|feat: Dar de alta la nómina y su cobro en los dos servicios");
  assert.equal(git(pagos, ["status", "--porcelain"]), "");
  assert.equal(git(rrhh, ["status", "--porcelain"]), "");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE");
});

test("la frontera es la instalación: fuera de ella, o en otra instalación anidada, no se escribe", async (t) => {
  const { root } = await raiz(t);
  const otra = join(root, "otra");
  await mkdir(otra);
  await applyInstallPlan(await buildInstallPlan({ project: otra, name: "Otra", scm: "none" }));
  for (const path of ["../fuera/x.mjs", "otra/src/x.mjs", join(otra, "x.mjs")]) {
    const verdict = await writeDecision(root, path, { agentId: "dev-a" });
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /^WRITE-OUTSIDE-PROJECT: .*sale de la instalación.*dentro de su instalación/, path);
  }
  for (const writeSet of [["otra/src/**"], ["../fuera/**"]]) {
    await assert.rejects(addAuthorizedWorkItem({ project: root, goal: "Escribir fuera de la instalación de la raíz", risk: "low",
      readSet: ["pagos/**"], writeSet, acceptance: ["Existe"], tests: ['node -e "process.exit(0)"'] }), /WRITE-OUTSIDE-PROJECT/, JSON.stringify(writeSet));
  }
  // La instalación anidada es la suya: desde dentro, trabaja sobre ella.
  assert.equal(await containingProject(otra), await resolveProject(otra));
});
