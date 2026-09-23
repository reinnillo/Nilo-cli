import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveProject } from "#core/paths";
import { setOwnerProfile } from "#governance/owner-profile";
import { normalizeRemote, resolveGitAccount, showGitIdentity } from "#install/git-identity";

const FAKE_GH = fileURLToPath(new URL("./support/fake-gh.mjs", import.meta.url));

/** Un directorio con NILO_HOME propio y sin la configuración Git global ni de sistema de esta máquina. */
async function entorno(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-git-identity-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  Object.assign(process.env, { NILO_HOME: join(parent, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(parent, "global.gitconfig"),
    NILO_GH_PATH: FAKE_GH, FAKE_GH_TOKENS: JSON.stringify({ "alex-work": "gho_TOKEN_TRABAJO_1234567890" }) });
  return parent;
}

async function repo(parent, name, remotes = {}) {
  const path = join(parent, ...name.split("/"));
  await mkdir(path, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  for (const [remote, url] of Object.entries(remotes)) git(["remote", "add", remote, url]);
  return resolveProject(path);
}

const CUENTAS = {
  trabajo: { login: "alex-work", name: "Alex Work", email: "alex@work.invalid", transport: "https" },
  personal: { login: "alex", name: "Alex", email: "alex@personal.invalid", transport: "ssh", ssh_key: "~/.ssh/id_personal" },
};

async function perfil(root, parent, { withDefault = true } = {}) {
  await setOwnerProfile({ project: root, scope: "user", field: "accounts", value: JSON.stringify(CUENTAS), apply: true });
  const rules = [{ account: "trabajo", remote: "github.com/acme/*" }, { account: "personal", remote: "github.com/alex/*" },
    { account: "personal", path: `${parent.replaceAll("\\", "/")}/personal/**` }, ...(withDefault ? [{ account: "personal", default: true }] : [])];
  await setOwnerProfile({ project: root, scope: "user", field: "rules", value: JSON.stringify(rules), apply: true });
}

test("un remoto se normaliza igual en HTTPS, SSH y ssh://", () => {
  for (const url of ["https://github.com/acme/api.git", "git@github.com:acme/api.git", "ssh://git@github.com/acme/api", "https://token@GitHub.com/acme/api/"]) {
    assert.equal(normalizeRemote(url), "github.com/acme/api", url);
  }
  assert.equal(normalizeRemote("no es un remoto"), null);
});

test("la cuenta se resuelve por remoto HTTPS y SSH, por ruta, por defecto y por fijación del proyecto", async (t) => {
  const parent = await entorno(t);
  const https = await repo(parent, "acme-https", { origin: "https://github.com/acme/api.git" });
  await perfil(https, parent);
  const porHttps = await resolveGitAccount(https);
  assert.deepEqual([porHttps.status, porHttps.alias, porHttps.rule_index], ["resolved", "trabajo", 0]);
  assert.match(porHttps.reason, /regla 0 por remoto/);

  const ssh = await repo(parent, "acme-ssh", { origin: "git@github.com:acme/web.git" });
  assert.equal((await resolveGitAccount(ssh)).alias, "trabajo");

  // Sin remoto, por ruta; fuera de toda ruta, por defecto.
  const porRuta = await resolveGitAccount(await repo(parent, "personal/notas"));
  assert.deepEqual([porRuta.alias, porRuta.rule_index], ["personal", 2]);
  const porDefecto = await resolveGitAccount(await repo(parent, "otro"));
  assert.deepEqual([porDefecto.alias, porDefecto.rule_index], ["personal", 3]);
  assert.match(porDefecto.reason, /por defecto/);

  // La fijación del proyecto gana sobre las reglas.
  await setOwnerProfile({ project: https, scope: "project", field: "git_account", value: "personal", apply: true });
  const fijada = await resolveGitAccount(https);
  assert.deepEqual([fijada.alias, fijada.reason], ["personal", "fijada por git_account en .Nilo/OWNER.md"]);
});

test("remotos que apuntan a cuentas distintas son ambiguos, y sin regla que cubra el repo queda sin asignar", async (t) => {
  const parent = await entorno(t);
  const ambiguo = await repo(parent, "fork", { origin: "https://github.com/acme/api.git", upstream: "https://github.com/alex/api.git" });
  await perfil(ambiguo, parent, { withDefault: false });
  const resultado = await resolveGitAccount(ambiguo);
  assert.equal(resultado.status, "ambiguous");
  assert.deepEqual(resultado.candidates.map((entry) => entry.alias).sort(), ["personal", "trabajo"]);
  assert.match(resultado.reason, /git_account/);

  const ajeno = await resolveGitAccount(await repo(parent, "ajeno", { origin: "https://gitlab.com/otro/cosa.git" }));
  assert.equal(ajeno.status, "unassigned");
  // Sin cuentas en el perfil no se exige nada.
  process.env.NILO_HOME = join(parent, "home-vacio");
  assert.equal((await resolveGitAccount(ambiguo)).status, "no-profile");
});

test("git:identity:show dice la cuenta, la configuración con su ámbito y la sesión de gh, sin imprimir el token", async (t) => {
  const parent = await entorno(t);
  const root = await repo(parent, "mostrar", { origin: "https://github.com/acme/api.git" });
  await perfil(root, parent);
  execFileSync("git", ["config", "--local", "user.name", "Otra Persona"], { cwd: root });
  const shown = await showGitIdentity({ project: root });
  assert.equal(shown.expected.login, "alex-work");
  assert.equal(shown.gh.session, "active");
  assert.equal(shown.effective.user_name.scope, "local");
  assert.equal(shown.matches, false);
  assert.ok(shown.mismatches.some((entry) => entry.key === "user.name" && entry.observed === "Otra Persona"));
  assert.equal(shown.fix, "nilo git:identity:apply --apply");
  assert.doesNotMatch(JSON.stringify(shown), /gho_TOKEN_TRABAJO/);

  // Un login sin sesión se dice como tal.
  process.env.FAKE_GH_TOKENS = "{}";
  assert.equal((await showGitIdentity({ project: root })).gh.session, "missing");
});
