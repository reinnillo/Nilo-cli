import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { exists } from "#core/paths";

/**
 * Migración a 15.0.0: hay un solo flujo y flash se retira (F4). Upgrade archiva
 * byte a byte sus registros en `.Nilo/runtime/legacy-15/`, dice qué flashes
 * quedaron abiertos y retira la guía que instalaba el producto.
 */

const flash = (id, status) => `${JSON.stringify({ schema_version: "2.0.0", id, status, requested: { text: `Urgencia ${id} del propietario`, by: "propietario", at: "2026-10-01T00:00:00.000Z" } })}\n`;
const ESTADO = Object.freeze({
  ".Nilo/work/flash/FLASH-001.json": flash("FLASH-001", "DEPLOYED"),
  ".Nilo/work/flash/FLASH-001.md": "# FLASH-001 — cambio flash\n",
  ".Nilo/work/flash/FLASH-002.json": flash("FLASH-002", "DONE"),
});

async function proyecto14(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-release-15-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Proyecto 14", scm: "none", docsProfile: "minimal" }));
  for (const [path, content] of Object.entries(ESTADO)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  await writeFile(join(root, ".Nilo", "guides", "flash.md"), "# Guía: modo flash\n", "utf8");
  return root;
}

test("upgrade archiva los flashes en legacy-15, dice cuáles quedaron abiertos y retira su guía; rollback los devuelve", async (t) => {
  const root = await proyecto14(t);
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.legacy_15.open_flashes, [{ id: "FLASH-001", status: "DEPLOYED", request: "Urgencia FLASH-001 del propietario" }]);
  assert.match(preview.legacy_15.next, /work:add/);
  const applied = await applyUpgrade({ project: root, apply: true });
  for (const [path, content] of Object.entries(ESTADO)) {
    assert.equal(await exists(join(root, path)), false, `${path} sale de su sitio`);
    assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-15", path.replace(/^\.Nilo\//, "")), "utf8"), content, `${path} se archiva tal cual`);
  }
  assert.equal(await exists(join(root, ".Nilo", "guides", "flash.md")), false, "la guía del producto se retira");
  assert.equal(await exists(join(root, ".Nilo", "guides", "deploy.md")), true, "y llega la del despliegue");
  assert.equal((await applyUpgrade({ project: root })).idempotent, true, "un segundo upgrade no archiva ni cambia nada");
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(join(root, ".Nilo/work/flash/FLASH-001.json"), "utf8"), ESTADO[".Nilo/work/flash/FLASH-001.json"]);
});

test("upgrade archiva los mensajes que el límite de contexto retuvo, los dice y retira el hook que negaba herramientas (C1)", async (t) => {
  const root = await proyecto14(t);
  const held = { session_id: "s-1", prompts: [{ at: "2026-10-20T10:00:00.000Z", text: "añade el endpoint de saldo" }] };
  const heldPath = ".Nilo/runtime/relay/held-s-1.json";
  await mkdir(join(root, ".Nilo", "runtime", "relay"), { recursive: true });
  await writeFile(join(root, heldPath), JSON.stringify(held), "utf8");
  await writeFile(join(root, ".Nilo", "hooks", "context-gate.mjs"), "// gate de 14.x\n", "utf8");
  // C2: la cadena de relevos, su último fallo y el hook del relevo de 14.x.
  const chain = `${JSON.stringify({ event: "relay", n: 1, short_id: "feed0001" })}\n`;
  await writeFile(join(root, ".Nilo", "runtime", "relay", "chain.jsonl"), chain, "utf8");
  await writeFile(join(root, ".Nilo", "hooks", "claude-relay-hook.mjs"), "// relevo de 14.x\n", "utf8");
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.legacy_15.held_prompts, held.prompts);
  await applyUpgrade({ project: root, apply: true });
  assert.equal(await exists(join(root, heldPath)), false);
  assert.deepEqual(JSON.parse(await readFile(join(root, ".Nilo", "runtime", "legacy-15", "runtime", "relay", "held-s-1.json"), "utf8")), held);
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-15", "runtime", "relay", "chain.jsonl"), "utf8"), chain);
  assert.equal(await exists(join(root, ".Nilo", "runtime", "relay", "chain.jsonl")), false);
  for (const hook of ["context-gate.mjs", "claude-relay-hook.mjs"]) assert.equal(await exists(join(root, ".Nilo", "hooks", hook)), false, hook);
  assert.equal(await exists(join(root, ".Nilo", "hooks", "claude-autonomy-hook.mjs")), true);
});
