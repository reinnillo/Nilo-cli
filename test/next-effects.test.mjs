import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { readUnattended, writeUnattended } from "#autonomy/unattended-store";
import { applyNextEffects, nextAction, nextDecision } from "#work/next";
import { projectView } from "#view/project-view";
import { absenceReport } from "#agents/relay";

/**
 * V1 (22.4.1): `next` separa la decisión, que sólo lee, de sus efectos. Hasta
 * 22.4.0 `nextAction` marcaba los runs sin latido, registraba la decisión de
 * seguir sin un insumo y consumía los avisos de «una sola vez» en cualquier
 * lector: la vista, `wake` o el relevo podían quedarse con el «mientras no
 * estabas…» que debía llegar a la sesión del propietario.
 */

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-efectos-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "efectos");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Efectos" }));
  const root = await resolveProject(created);
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-owner" });
  const run = (run_id, fields) => writeExternalRun(root, { schema_version: "1.0.0", run_id, provider: "codex", initiative_id: null, access: "read",
    status: "COMPLETED", started_at: "2026-11-20T10:00:00.000Z", finished_at: "2026-11-20T10:02:00.000Z", out: `.Nilo/runtime/external/${run_id}/out`,
    produced: [], confinement: "enforced", delivered_at: null, ...fields });
  // Un run terminado sin entregar, uno vivo que dejó de latir y una sesión desatendida terminada.
  await run("ext-fin1-aaaaaa", {});
  await run("ext-vivo1-bbbbbb", { status: "RUNNING", finished_at: null, heartbeat_at: "2026-11-20T10:01:00.000Z" });
  await writeUnattended(root, { session_id: "una-v1-0a1b2c", status: "COMPLETED", motive: "work", account: "principal",
    started_at: "2026-11-20T09:00:00.000Z", finished_at: "2026-11-20T09:30:00.000Z" });
  return root;
}

/** El hash de cada fichero de `.Nilo`: si un lector escribe, cambia. */
async function treeHash(root) {
  const hash = createHash("sha256");
  const walk = async (directory) => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else hash.update(`${path}\0`).update(await readFile(path));
    }
  };
  await walk(join(root, ".Nilo"));
  return hash.digest("hex");
}

/** Lo que hace `nilo next`, también desde el hook de contexto: entrega la decisión y después aplica sus efectos. */
async function deliver(root, sessionId, consumer = {}) {
  const { payload, effects } = await nextDecision({ project: root, sessionId });
  await applyNextEffects(root, effects, consumer);
  return payload;
}

test("V1: la vista, la decisión de wake, el relevo y el next con sesión sin entregar no cambian ningún fichero de .Nilo", async (t) => {
  const root = await fixture(t);
  const before = await treeHash(root);
  const view = await projectView(root);
  assert.ok(view.now);
  // Lo que lee wake y el relevo sin sesión: la decisión sola.
  const wake = await nextAction({ project: root });
  assert.equal(wake.external_interrupted?.[0]?.run, "ext-vivo1-bbbbbb", "el run sin latido se lee cortado");
  await absenceReport({ project: root });
  // El relevo con sesión (fin de turno) decide sin entregar los avisos.
  const decided = await nextAction({ project: root, sessionId: "S-owner" });
  assert.deepEqual(decided.external_finished.map((entry) => entry.run).sort(), ["ext-fin1-aaaaaa", "ext-vivo1-bbbbbb"]);
  assert.equal(decided.unattended_finished.sessions[0].session_id, "una-v1-0a1b2c");
  assert.equal(await treeHash(root), before, "ningún fichero de .Nilo cambió");
  assert.equal((await readExternalRun(root, "ext-vivo1-bbbbbb")).status, "RUNNING", "el corte no se persistió al leer");
});

test("V1: cada aviso llega una vez a quien lo entrega, también si falla entre leer y marcar; lo desatendido no lo consume otra desatendida", async (t) => {
  const root = await fixture(t);
  // Falla entre leer y marcar: decidió y entregó, pero no aplicó los efectos. Los avisos vuelven.
  const lost = await nextDecision({ project: root, sessionId: "S-owner" });
  assert.equal(lost.payload.external_finished.length, 2);
  // Una sesión desatendida recibe el final de los runs, pero no se lleva el aviso de lo desatendido.
  const unattended = await deliver(root, "S-owner", { unattended: true });
  assert.deepEqual(unattended.external_finished.map((entry) => entry.run).sort(), ["ext-fin1-aaaaaa", "ext-vivo1-bbbbbb"]);
  assert.equal((await readUnattended(root, "una-v1-0a1b2c")).announced_at, undefined);
  const first = await deliver(root, "S-owner");
  assert.equal(first.external_finished, undefined, "los runs ya se entregaron una vez");
  assert.equal(first.unattended_finished.sessions.length, 1, "lo desatendido llega a la sesión del propietario");
  const marked = (await readExternalRun(root, "ext-fin1-aaaaaa")).announced_at;
  assert.ok(marked);
  // El corte quedó persistido por quien lo entregó, con su nombre.
  const cut = await readExternalRun(root, "ext-vivo1-bbbbbb");
  assert.deepEqual([cut.status, cut.interrupted.detected_by], ["INTERRUPTED", "next"]);
  // No se repite, y aplicar otra vez los mismos efectos no cambia nada.
  const second = await deliver(root, "S-owner");
  assert.equal(second.external_finished, undefined);
  assert.equal(second.unattended_finished, undefined);
  const again = await treeHash(root);
  await applyNextEffects(root, lost.effects);
  assert.equal(await treeHash(root), again, "los efectos son idempotentes");
  assert.equal((await readExternalRun(root, "ext-fin1-aaaaaa")).announced_at, marked);
});
