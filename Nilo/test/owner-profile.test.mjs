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
import { projectView } from "#view/project-view";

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

test("la identidad de proyecto validada prevalece sobre la del usuario", async (t) => {
  const data = await fixture("identidad-proyecto"); t.after(data.cleanup);
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  await perfilCompleto(data.root);
  for (const [field, value] of Object.entries({ name: "Andrea Pérez", email: "andrea@example.org", phone: "+57 300 123 4567", organization: "Ejemplo", role: "Dueña", location: "Medellín", timezone: "America/Bogota", links: { github: "https://github.com/andrea" } })) {
    await setOwnerProfile({ project: data.root, scope: "project", field, value: JSON.stringify(value), apply: true });
  }
  const effective = (await loadOwnerProfile(data.root)).effective;
  assert.equal(effective.name, "Andrea Pérez");
  assert.equal(effective.email, "andrea@example.org");
  assert.equal(effective.links.github, "https://github.com/andrea");
  for (const [field, value] of Object.entries({ email: "invalid", phone: "abc", timezone: "Mars/Olympus", links: { web: "http://example.org" } })) {
    await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field, value: JSON.stringify(value), apply: true }));
  }
});

test("la identidad privada exige que git ignore el perfil y no lo rastree", async (t) => {
  const data = await fixture("perfil-privado"); t.after(data.cleanup);
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  const update = () => setOwnerProfile({ project: data.root, scope: "project", field: "email", value: "owner@example.org", apply: true });
  await writeFile(join(data.root, ".gitignore"), "");
  await assert.rejects(update(), /OWNER-PROFILE-NOT-PRIVATE/);
  await writeFile(join(data.root, ".gitignore"), "/.Nilo/\n");
  execFileSync("git", ["add", "-f", ".Nilo/OWNER.md"], { cwd: data.root });
  await assert.rejects(update(), /OWNER-PROFILE-NOT-PRIVATE/);
  execFileSync("git", ["rm", "--cached", "-q", ".Nilo/OWNER.md"], { cwd: data.root });
  await update();
  await writeFile(join(data.root, ".gitignore"), "");
  const action = await nextAction({ project: data.root });
  assert.ok(action.blockers.some((item) => item.code === "OWNER-PROFILE-NOT-PRIVATE"));
});

test("un perfil 1.0.0 confirmado conserva su hash y su estado", async (t) => {
  const data = await fixture("perfil-antiguo"); t.after(data.cleanup);
  const path = join(data.root, ".Nilo", "OWNER.md");
  await writeFile(path, renderOwnerProfile({ schema_version: "1.0.0", owner: "alex", git_account: null }));
  await setOwnerProfile({ project: data.root, scope: "project", apply: true });
  const before = await readFile(path, "utf8");
  const profile = await loadOwnerProfile(data.root);
  assert.equal(profile.project.state, "confirmed");
  assert.equal(profile.project.frontmatter.schema_version, "1.0.0");
  assert.equal(await readFile(path, "utf8"), before);
});

test("scm none no permite filtrar identidad en un repositorio Git que contiene el proyecto", async (t) => {
  const data = await fixture("git-con-scm-none"); t.after(data.cleanup);
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.scm = { provider: "none" };
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(data.root, ".gitignore"), "");
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "email", value: "owner@example.org", apply: true }), /OWNER-PROFILE-NOT-PRIVATE/);
});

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

test("owner:set rechaza secretos, campos inválidos y la clave pública", async (t) => {
  const data = await fixture("rechazos"); t.after(data.cleanup);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "user", field: "accounts.personal.gh_token", value: "ghp_x", apply: true }),
    /OWNER-PROFILE-SECRET-FORBIDDEN/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "email", value: "x", apply: true }),
    /OWNER-PROFILE-EMAIL-INVALID/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "user", field: "signing_public_key", value: "x", apply: true }),
    /OWNER-SET-FIELD-RESERVED: signing_public_key .*Nilo ya no usa clave del propietario/);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "standing_approvals", value: [], apply: true }),
    /OWNER-SET-FIELD-RESERVED: standing_approvals .*las aprobaciones de ejecución ya no existen/);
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
  assert.deepEqual(Object.keys(shown.effective).sort(), ["accounts", "aliases", "email", "git_account", "id", "links", "location", "name", "organization", "phone", "role", "rules", "timezone"]);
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
  assert.equal((await writeDecision(data.root, ".Nilo/runtime/planning/owner.json")).decision, "allow", "el borrador de owner:set --from se redacta");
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

test("owner:set aplica un lote completo de forma atómica y rechaza deriva", async (t) => {
  const data = await fixture("lote"); t.after(data.cleanup);
  const input = join(data.root, "owner.json");
  const path = join(data.root, ".Nilo", "OWNER.md");
  const env = { ...process.env, NILO_HOME: data.home };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, "owner:set", "--scope", "project", "--from", input, "--project", data.root, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }));
  await writeFile(input, JSON.stringify({ name: "Andrea Pérez", email: "andrea@example.org", links: { github: "andrea" } }));
  const before = await readFile(path, "utf8");
  assert.equal(run().status, "preview");
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(run("--apply").status, "updated");
  const written = await readFile(path, "utf8");
  assert.equal((await loadOwnerProfile(data.root)).effective.name, "Andrea Pérez");
  await writeFile(input, JSON.stringify({ name: "Otro nombre", email: "incorrecto" }));
  assert.throws(() => run("--apply"), /OWNER-PROFILE-EMAIL-INVALID/);
  assert.equal(await readFile(path, "utf8"), written);
  const parsed = parseOwnerProfile(written);
  await writeFile(path, renderOwnerProfile({ ...parsed.frontmatter, name: "editado" }, parsed.prose));
  await writeFile(input, JSON.stringify({ name: "Otro nombre" }));
  assert.throws(() => run("--apply"), /OWNER-PROFILE-DRIFT/);
});

test("el hook recibe nombre y alias, la vista muestra el perfil y el contacto no entra al contexto", async (t) => {
  const data = await fixture("contexto-propietario"); t.after(data.cleanup);
  await setOwnerProfile({ project: data.root, scope: "project", fields: { owner: "andrea", name: "Andrea Pérez", email: "andrea@example.org", phone: "+57 300 123 4567" }, apply: true });
  const view = await projectView(data.root);
  assert.equal(view.now.owner.name, "Andrea Pérez");
  assert.equal(view.now.owner.email, "andrea@example.org");
  await syncAgentIntegration({ project: data.root, apply: true });
  const hook = join(data.root, ".Nilo", "hooks", "claude-context-hook.mjs");
  const response = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [hook], { cwd: data.root, env: { ...process.env, NILO_HOME: data.home } },
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: "owner-test" }));
  });
  const context = response.hookSpecificOutput.additionalContext;
  assert.match(context, /Andrea Pérez/);
  assert.match(context, /andrea/);
  assert.doesNotMatch(context, /andrea@example.org|300 123 4567/);
});

test("el perfil recuerda si se preguntó por la identidad aunque no se hayan dado datos", async (t) => {
  const data = await fixture("pregunta-identidad"); t.after(data.cleanup);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "identity_prompted", value: '"sí"', apply: true }), /OWNER-PROFILE-FIELD-INVALID/);
  await setOwnerProfile({ project: data.root, scope: "project", field: "identity_prompted", value: "true", apply: true });
  const shown = await showOwnerProfile({ project: data.root });
  assert.equal(shown.project.frontmatter.identity_prompted, true);
  assert.equal(shown.project.state, "confirmed");
});

test("un alias antiguo con datos de contacto no entra al contexto", async (t) => {
  const data = await fixture("alias-privado"); t.after(data.cleanup);
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "andrea@example.org", apply: true }), /OWNER-PROFILE-OWNER-INVALID/);
  for (const value of ["Andrea\n123", "+57 300 123 4567"]) {
    await setOwnerProfile({ project: data.root, scope: "project", field: "owner", value, apply: true });
    const payload = await nextAction({ project: data.root });
    assert.equal(payload.owner.alias, null);
  }
});

test("un alias libre con posible contacto tampoco se escribe en un perfil público", async (t) => {
  const data = await fixture("alias-publico"); t.after(data.cleanup);
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  await writeFile(join(data.root, ".gitignore"), "");
  await assert.rejects(setOwnerProfile({ project: data.root, scope: "project", field: "owner", value: "+57 300 123 4567", apply: true }), /OWNER-PROFILE-NOT-PRIVATE/);
});

test("el nombre que reciben los agentes no puede ser un dato de contacto", async (t) => {
  const data = await fixture("nombre-contacto"); t.after(data.cleanup);
  await setOwnerProfile({ project: data.root, scope: "user", field: "name", value: "andrea@example.org", apply: true });
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.owner.name, null);
});
