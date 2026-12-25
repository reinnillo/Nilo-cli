import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { inventoryProject } from "#knowledge/exploration";
import { latestProbe, listProbes } from "#knowledge/probes";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-inventario-${process.pid}`);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const SECRET = "DATABASE_PASSWORD=Pa55-del-respaldo-viejo\n";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Prueba", "-c", "user.email=prueba@example.com", "-c", "commit.gpgsign=false", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

async function put(root, path, content = "x\n") {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
}

/**
 * Una raíz de trabajo con dos repos y los restos de cada familia, cada uno con
 * su prueba (X2, 18.0.0). La instalación no es un repo: sus repos son los de debajo.
 */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-inventario-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "raiz");
  const api = join(root, "servicios", "api");
  const web = join(root, "servicios", "web");
  for (const repo of [api, web]) {
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
  }
  await put(api, "server.js", "console.log('v1')\n");
  await put(api, "CLAUDE.md", "# adaptador\n");
  await put(api, ".gitignore", "response.json.keep\n");
  git(api, "add", ".");
  git(api, "commit", "-q", "-m", "primera versión");
  await put(api, "server.js", "console.log('v2')\n");
  await put(api, "nuevo.js");
  await put(api, "canción nueva.js");
  await put(api, ".env", SECRET);
  await put(api, ".env.bak", SECRET);
  await put(api, ".env.prev", "DATABASE_PASSWORD=otra-clave-distinta\n");
  await put(api, ".mcp.json", "{}\n");
  await put(api, "response.json", "{\"ok\":true}\n");
  await put(api, "dist.prev-2026-10-01/index.js");
  await put(web, ".gitignore", ".codex/\n");
  await put(web, ".codex/config.toml");
  await put(web, ".Nilo/config.json", "{}\n");
  git(web, "add", ".gitignore");
  git(web, "commit", "-q", "-m", "ignora codex");
  await put(root, "node_modules/paquete/.env.bak", SECRET);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Inventario", scm: "none" }));
  return resolveProject(root);
}

test("el inventario da cada repo bajo la raíz con su rama, lo modificado y lo no seguido, y su último commit", async (t) => {
  const root = await fixture(t);
  const inventory = await inventoryProject(root);
  assert.deepEqual(inventory.repositories.map((repo) => repo.path), ["servicios/api", "servicios/web"]);
  const [api, web] = inventory.repositories;
  assert.match(api.branch, /^main/);
  assert.deepEqual(api.modified, ["server.js"]);
  assert.ok(api.untracked.includes("nuevo.js"));
  // Las rutas llegan enteras (G1, 1.0.24): sin -z, git la daba citada y con escapes octales.
  assert.ok(api.untracked.includes("canción nueva.js"), JSON.stringify(api.untracked));
  assert.equal(api.last_commit.subject, "primera versión");
  assert.match(api.last_commit.hash, /^[0-9a-f]{40}$/);
  assert.equal(web.last_commit.subject, "ignora codex");
  assert.equal(inventory.method, "inventory");
  assert.equal(inventory.stack, undefined, "ya no afirma lo que dicen los manifiestos");
});

test("cada familia de restos se prueba por fichero, y un respaldo de .env se reduce a su huella sin leerse", async (t) => {
  const root = await fixture(t);
  const { leftovers } = await inventoryProject(root);
  const by = (kind) => leftovers.filter((entry) => entry.kind === kind).map((entry) => entry.path).sort();
  assert.deepEqual(by("nilo-anidado"), ["servicios/web/.Nilo"], "el .Nilo de la instalación no es un resto");
  assert.deepEqual(by("respaldo-env"), ["servicios/api/.env.bak", "servicios/api/.env.prev"], "lo de node_modules no cuenta");
  assert.deepEqual(by("copia-dist"), ["servicios/api/dist.prev-2026-10-01"]);
  assert.deepEqual(by("salida-de-agente"), ["servicios/api/response.json"]);
  assert.deepEqual(by("config-local-sin-ignorar"), ["servicios/api/.mcp.json"], "el .codex que su repo ignora no es un resto");
  assert.deepEqual(by("adaptador-versionado"), ["servicios/api/CLAUDE.md"]);
  const backup = leftovers.find((entry) => entry.path === "servicios/api/.env.bak");
  assert.deepEqual({ sha256: backup.sha256, matches_live: backup.matches_live }, { sha256: hash(SECRET), matches_live: true },
    "la huella dice que el respaldo es el .env vivo sin revelarlo");
  assert.equal(leftovers.find((entry) => entry.path === "servicios/api/.env.prev").matches_live, false);
  assert.doesNotMatch(JSON.stringify(leftovers), /Pa55-del-respaldo-viejo|otra-clave-distinta/);
});

test("install registra el inventario como la primera evidencia de la exploración", async (t) => {
  const root = await fixture(t);
  const inventory = await latestProbe(root, "inventory");
  assert.ok(inventory, "la instalación deja una sonda inventory");
  assert.equal(inventory.status, "ok");
  assert.deepEqual(inventory.summary.repositories.map((repo) => repo.path), ["servicios/api", "servicios/web"]);
  assert.ok(inventory.summary.leftovers.length >= 6);
  const stored = await readFile(join(root, ".Nilo", "exploration", "probes", `${inventory.id}.json`), "utf8");
  assert.doesNotMatch(stored, /Pa55-del-respaldo-viejo/);
  assert.equal((await listProbes(root)).length, 1);
});
