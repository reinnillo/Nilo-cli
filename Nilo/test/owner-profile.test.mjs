import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { loadOwnerProfile, parseOwnerProfile, renderOwnerProfile, setOwnerProfile, showOwnerProfile } from "#governance/owner-profile";
import { syncAgentIntegration } from "#agents/hooks";
import { writeDecision } from "#work/reservations";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

/** Proyecto instalado y un NILO_HOME propio: el perfil de usuario de la máquina no entra en la prueba. */
async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-owner-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Owner" }));
  const home = join(parent, "home");
  process.env.NILO_HOME = home;
  return { root: await resolveProject(created), home, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function perfilCompleto(root) {
  await setOwnerProfile({ project: root, scope: "user", field: "id", value: "alex", apply: true });
  await setOwnerProfile({ project: root, scope: "user", field: "name", value: "Alex", apply: true });
  await setOwnerProfile({ project: root, scope: "user", field: "email", value: "alex@example.invalid", apply: true });
  await setOwnerProfile({ project: root, scope: "project", field: "owner", value: "alex", apply: true });
}

test("init deja una plantilla de proyecto sin datos personales que no cambia nada", async (t) => {
  const data = await fixture("plantilla"); t.after(data.cleanup);
  const text = await readFile(join(data.root, ".Nilo", "OWNER.md"), "utf8");
  const parsed = parseOwnerProfile(text);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.frontmatter.owner, null);
  assert.doesNotMatch(text, /@/);
  const shown = await showOwnerProfile({ project: data.root });
  assert.equal(shown.project.state, "empty");
  assert.equal(shown.user.state, "absent");
  assert.equal(shown.effective.id, null);
  assert.deepEqual(shown.drift, []);
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.blockers.some((entry) => entry.code.startsWith("OWNER-")), false, "sin perfil, next no cambia");
});

test("owner:show fusiona usuario y proyecto, y nunca imprime secretos", async (t) => {
  const data = await fixture("fusion"); t.after(data.cleanup);
  await perfilCompleto(data.root);
  const shown = await showOwnerProfile({ project: data.root });
  assert.equal(shown.user.state, "confirmed");
  assert.equal(shown.project.state, "confirmed");
  assert.equal(shown.effective.id, "alex");
  assert.equal(shown.effective.name, "Alex");
  assert.ok(shown.profile_sha256);
  assert.deepEqual(shown.warnings, []);

  // Un alias que el usuario no declara se avisa.
  await setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "otra-persona", apply: true });
  const mismatch = await loadOwnerProfile(data.root);
  assert.match(mismatch.warnings[0], /OWNER-PROFILE-ALIAS-UNKNOWN/);
});

test("owner:set rechaza secretos, correos en el proyecto, campos desconocidos y la clave pública", async (t) => {
  const data = await fixture("rechazos"); t.after(data.cleanup);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "user", field: "accounts.personal.gh_token", value: "ghp_x", apply: true }),
    /OWNER-PROFILE-SECRET-FORBIDDEN/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "alex@example.invalid", apply: true }),
    /OWNER-PROFILE-PERSONAL-DATA-FORBIDDEN/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "email", value: "x", apply: true }),
    /OWNER-PROFILE-FIELD-UNKNOWN/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "user", field: "signing_public_key", value: "x", apply: true }),
    /OWNER-SET-FIELD-RESERVED: signing_public_key .*Nilo ya no usa clave del propietario/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "standing_approvals", value: [], apply: true }),
    /OWNER-SET-FIELD-RESERVED: standing_approvals .*9.0.0 retiró las aprobaciones/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "global", field: "id", value: "x", apply: true }),
    /OWNER-SET-SCOPE-REQUIRED/);
  // Un rechazo no deja nada escrito.
  assert.equal((await showOwnerProfile({ project: data.root })).user.exists, false);
});

// M5 (17.0.0): el perfil es identidad y cuentas Git; las preferencias de trabajo van en la memoria del proyecto.
test("OWNER.md se queda con identidad y cuentas Git: defaults no se escribe y un perfil que lo traía se sigue leyendo sin él", async (t) => {
  const data = await fixture("solo-identidad"); t.after(data.cleanup);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "user", field: "defaults.tono", value: "breve", apply: true }),
    /OWNER-SET-FIELD-RESERVED: defaults .*memoria del proyecto con nilo memory:add --type feedback/);
  await perfilCompleto(data.root);
  const shown = await showOwnerProfile({ project: data.root });
  assert.deepEqual(Object.keys(shown.effective).sort(), ["accounts", "aliases", "git_account", "id", "name", "rules"]);
  assert.match(await readFile(join(data.home, "OWNER.md"), "utf8"), /las preferencias de trabajo van en la memoria del proyecto/);

  // Un perfil de antes con defaults: se lee, se reconfirma y no aporta nada al perfil efectivo.
  const path = join(data.home, "OWNER.md");
  const parsed = parseOwnerProfile(await readFile(path, "utf8"));
  await writeFile(path, renderOwnerProfile({ ...parsed.frontmatter, defaults: { tono: "breve" } }, parsed.prose), "utf8");
  const reconfirmed = await setOwnerProfile({ project: data.root, scope: "user", apply: true });
  assert.equal(reconfirmed.status, "reconfirmed");
  const effective = (await loadOwnerProfile(data.root)).effective;
  assert.equal(effective.id, "alex");
  assert.equal(effective.defaults, undefined);
});

test("owner:set es idempotente, conserva la prosa y sin --apply no escribe", async (t) => {
  const data = await fixture("idempotente"); t.after(data.cleanup);
  const preview = await setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "alex" });
  assert.equal(preview.status, "preview");
  assert.equal(parseOwnerProfile(await readFile(join(data.root, ".Nilo", "OWNER.md"), "utf8")).frontmatter.owner, null);

  await setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "alex", apply: true });
  const path = join(data.root, ".Nilo", "OWNER.md");
  // La prosa es del propietario: editarla no es deriva y owner:set la conserva.
  await writeFile(path, `${await readFile(path, "utf8")}\n## Notas propias\n\nPrefiero revisar los releases a mano.\n`, "utf8");
  assert.equal((await showOwnerProfile({ project: data.root })).project.state, "confirmed");
  const before = await readFile(path, "utf8");
  const again = await setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "alex", apply: true });
  assert.equal(again.changed, false);
  assert.equal(again.status, "unchanged");
  assert.equal(await readFile(path, "utf8"), before, "repetir el mismo valor no reescribe el archivo");

  await setOwnerProfile({ project: data.root, scope: "project", field: "git_account", value: "personal", apply: true });
  const after = await readFile(path, "utf8");
  assert.match(after, /Prefiero revisar los releases a mano\./);
  assert.equal(parseOwnerProfile(after).frontmatter.git_account, "personal");
  await setOwnerProfile({ project: data.root, scope: "project", field: "git_account", value: "null", apply: true });
  assert.equal("git_account" in parseOwnerProfile(await readFile(path, "utf8")).frontmatter, false, "null borra el campo");
});

test("editar el frontmatter a mano deja OWNER-PROFILE-DRIFT y lo apaga hasta reconfirmarlo", async (t) => {
  const data = await fixture("deriva"); t.after(data.cleanup);
  await perfilCompleto(data.root);
  const path = join(data.root, ".Nilo", "OWNER.md");
  await writeFile(path, (await readFile(path, "utf8")).replace('"git_account": null', '"git_account": "trabajo"'), "utf8");

  const profile = await loadOwnerProfile(data.root);
  assert.equal(profile.project.state, "drift");
  assert.equal(profile.effective.git_account, null, "un nivel en deriva no aporta nada");
  const payload = await nextAction({ project: data.root });
  const blocker = payload.blockers.find((entry) => entry.code === "OWNER-PROFILE-DRIFT");
  assert.ok(blocker, "next publica la deriva");
  assert.equal(blocker.command, "nilo owner:set --scope project --apply");

  // Un frontmatter ilegible también es deriva: falla cerrado.
  const user = join(data.home, "OWNER.md");
  await writeFile(user, "---\n{ roto\n---\n", "utf8");
  assert.equal((await loadOwnerProfile(data.root)).user.state, "drift");
  await rm(user);

  const reconfirmed = await setOwnerProfile({ project: data.root, scope: "project", apply: true });
  assert.equal(reconfirmed.status, "reconfirmed");
  assert.equal((await loadOwnerProfile(data.root)).project.state, "confirmed");
  assert.equal((await nextAction({ project: data.root })).blockers.some((entry) => entry.code === "OWNER-PROFILE-DRIFT"), false);
});

test("el veredicto de escritura deniega el perfil del propietario y su confirmación", async (t) => {
  const data = await fixture("veredicto"); t.after(data.cleanup);
  for (const path of [".Nilo/OWNER.md", ".Nilo/runtime/owner-profile.json", join(data.home, "OWNER.md"), join(data.home, "keys", "owner.pem")]) {
    assert.equal((await writeDecision(data.root, path)).decision, "deny", path);
  }
  assert.equal((await writeDecision(data.root, ".Nilo/runtime/claims/U.json")).decision, "allow");
});

test("el write-gate de Claude deniega Write y Edit sobre los dos OWNER.md", async (t) => {
  const data = await fixture("gate"); t.after(data.cleanup);
  await syncAgentIntegration({ project: data.root, apply: true });
  const gate = join(data.root, ".Nilo", "hooks", "claude-write-gate.mjs");
  const run = (tool, filePath) => new Promise((resolve) => {
    const child = execFile(process.execPath, [gate], { cwd: data.root, env: { ...process.env, NILO_HOME: data.home } },
      (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, cwd: data.root, tool_input: { file_path: filePath } }));
  });
  for (const tool of ["Write", "Edit"]) {
    for (const target of [join(data.root, ".Nilo", "OWNER.md"), join(data.home, "OWNER.md")]) {
      const { error, stdout } = await run(tool, target);
      assert.equal(error, null);
      const decision = JSON.parse(stdout).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny", `${tool} ${target}`);
      assert.match(decision.permissionDecisionReason, /owner:set/);
    }
  }
});

test("la CLI escribe y muestra el perfil con --field y --value", async (t) => {
  const data = await fixture("cli"); t.after(data.cleanup);
  const env = { ...process.env, NILO_HOME: data.home };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", data.root], { encoding: "utf8", env }));
  const written = run("owner:set", "--scope", "user", "--field", "accounts.trabajo", "--value", '{"login":"alex-work","name":"Alex","email":"alex@work.invalid","transport":"https"}', "--apply");
  assert.equal(written.status, "updated");
  const shown = run("owner:show");
  assert.deepEqual(shown.effective.accounts, { trabajo: { login: "alex-work", name: "Alex", email: "alex@work.invalid", transport: "https" } });
});
