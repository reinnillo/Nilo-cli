import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { VERSION } from "#core/version";
import { agentIntegrationStatus } from "#agents/hooks";
import { nextAction } from "#work/next";

/**
 * Integración por defecto (I2, 6.0.0).
 *
 * La integración era opt-in: `init` y `upgrade` nunca la creaban, y un proyecto
 * sin ella no se reanclaba, no medía el contexto ni se relevaba. Ahora `init`
 * la instala, `upgrade` la activa donde falta o está desfasada, y `next` avisa.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-integracion-"));
  const created = join(parent, name);
  await mkdir(created);
  const installed = await applyInstallPlan(await buildInstallPlan({ project: created, name: "Integracion" }));
  return { root: await resolveProject(created), installed, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const record = (root) => join(root, ".Nilo", "runtime", "agents", "integration.json");
const blocker = async (root) => (await nextAction({ project: root })).blockers.find((entry) => entry.code === "AGENT-INTEGRATION-STALE") ?? null;

test("un proyecto nuevo sale de init con la integración instalada y al día", async (t) => {
  const data = await fixture("nuevo"); t.after(data.cleanup);
  assert.equal(data.installed.agentIntegration.status, "configured");
  assert.equal(data.installed.agentIntegration.settings, ".claude/settings.local.json");
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.ok(local.hooks.Stop?.length, "el relevo autónomo queda registrado");
  assert.match(local.statusLine.command, /claude-statusline\.mjs/);
  assert.deepEqual(local.enabledMcpjsonServers, ["nilo"]);
  assert.equal(JSON.parse(await readFile(record(data.root), "utf8")).version, VERSION);
  assert.deepEqual(await agentIntegrationStatus(data.root), { status: "current" });
  assert.equal(await blocker(data.root), null);
});

test("un proyecto sin integración la recibe con upgrade --apply, y next avisa mientras falte", async (t) => {
  const data = await fixture("anterior"); t.after(data.cleanup);
  // Como lo deja 5.23.0: sin configuración local ni registro.
  await rm(join(data.root, ".claude"), { recursive: true, force: true });
  await rm(record(data.root), { force: true });
  const missing = await blocker(data.root);
  assert.match(missing.detail, /no está instalada/);
  assert.equal(missing.command, "nilo agents:integration --apply");
  assert.equal(missing.owner_decision, undefined, "la instala el agente: no es una decisión del propietario (F2, 8.0.0)");

  const preview = await applyUpgrade({ project: data.root });
  assert.deepEqual([preview.agent_integration.status, preview.agent_integration.action], ["missing", "sync"]);
  const upgraded = await applyUpgrade({ project: data.root, apply: true });
  assert.equal(upgraded.agent_integration.status, "configured");
  assert.equal(await blocker(data.root), null);
  // Al día, el upgrade no tiene nada que hacer con ella.
  assert.equal((await applyUpgrade({ project: data.root })).agent_integration.action, "noop");
});

test("una integración de otra versión o con un CLI que ya no existe está desfasada", async (t) => {
  const data = await fixture("desfasada"); t.after(data.cleanup);
  const current = JSON.parse(await readFile(record(data.root), "utf8"));
  await writeFile(record(data.root), JSON.stringify({ ...current, version: "4.0.0" }), "utf8");
  assert.match((await blocker(data.root)).detail, /la escribió Nilo 4\.0\.0/);
  await writeFile(record(data.root), JSON.stringify({ ...current, cli: join(data.root, "no-existe", "nilo.mjs") }), "utf8");
  assert.match((await blocker(data.root)).detail, /CLI que ya no está/);
  // Alguien quitó los hooks de la configuración local: falta.
  await writeFile(record(data.root), JSON.stringify(current), "utf8");
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify({ theme: "dark" }), "utf8");
  assert.equal((await agentIntegrationStatus(data.root)).status, "missing");
  // Ilegible: desfasada, con el comando que la reescribe, sin romper next.
  await writeFile(join(data.root, ".claude", "settings.local.json"), "{ roto", "utf8");
  assert.equal((await blocker(data.root)).command, "nilo agents:integration --apply");
});
