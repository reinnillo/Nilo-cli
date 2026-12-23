import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { readJson } from "#core/json";
import { trackInputs, changedInput } from "#core/operation-inputs";
import { applyNextEffects, nextDecision } from "#work/next";
import { NEXT_REUSE_MAX_MS, nextReusePath, reusableNextDecision } from "#work/next-reuse";
import { LEASE_MINUTES, liveLeases, renewLeases, takeLease } from "#agents/relay-state";
import { writeExternalRun } from "#agents/external-runs";
import { releaseClaim } from "#work/claims";
import { updateAuthorizedWorkItem } from "./support/planning.mjs";
import { unitFile } from "#work/unit-ref";
import { proyectoGrande } from "./support/large-project.mjs";
// El catálogo de Codex de esta máquina cambia solo y la decisión lo lee: aquí, uno propio.
import "./support/codex-home.mjs";

/**
 * RD3 (1.6.0): `next` reutiliza su decisión si nada de lo que lee cambió. Hasta
 * 1.5.0 el hook de contexto la recalculaba entera en cada mensaje (más de 13 s
 * de CPU en un proyecto real con el hook esperando 10) y sólo después comparaba
 * huellas para decir «sin cambios».
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-next-reuse-${process.pid}`);
const SESSION = "S-reutiliza";

/** Una llamada como la de `nilo next` desde el hook: decide (o reutiliza), aplica sus efectos y guarda. */
async function turno(root, options = {}) {
  const started = performance.now();
  const decision = await reusableNextDecision({ project: root, sessionId: SESSION, ...options });
  const elapsed = performance.now() - started;
  await applyNextEffects(root, decision.effects);
  await decision.remember();
  return { ...decision, elapsed };
}

const without = ({ reused: _reused, session: _session, generated_at: _generated, ...rest }) => rest;

test("RD3: el segundo next sin cambios devuelve la misma decisión, lo dice y tarda una fracción del primero", async (t) => {
  const root = await proyectoGrande(t);
  const first = await turno(root);
  assert.equal(first.payload.reused, undefined);
  assert.ok(fs.existsSync(nextReusePath(root, SESSION)), "la decisión se guardó como efecto");
  const second = await turno(root);
  t.diagnostic(`primero ${Math.round(first.elapsed)} ms, segundo ${Math.round(second.elapsed)} ms`);
  assert.deepEqual(second.payload.reused, { decided_at: (await readJson(nextReusePath(root, SESSION))).decided_at });
  assert.deepEqual(without(second.payload), without(first.payload), "la misma decisión");
  assert.ok(second.payload.session, "la sección de la sesión se mide en cada turno");
  assert.ok(second.elapsed < 300, `el segundo tardó ${Math.round(second.elapsed)} ms; el techo es 300 ms`);
  assert.ok(second.elapsed < first.elapsed / 3, "una fracción del primero");
});

test("RD3: cambiar una unit, un claim, un run, un lease o un commit da una decisión nueva", async (t) => {
  const root = await proyectoGrande(t, { units: 6 });
  const paths = harnessPaths(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const cambios = {
    unit: () => updateAuthorizedWorkItem(root, "fixture/U-005", { acceptance: ["La suite termina en verde", "El helper tiene su prueba"] }),
    claim: async () => {
      const { claim_id: claimId } = await readJson(unitFile(paths.claims, "fixture/U-000"));
      await releaseClaim({ project: root, id: "fixture/U-000", claimId, owner: "dev-area-000" });
    },
    run: () => writeExternalRun(root, { schema_version: "1.0.0", run_id: "ext-rd3-abcdef", provider: "codex", initiative_id: "fixture", work_item_id: "fixture/U-003",
      status: "COMPLETED", started_at: "2026-12-16T10:00:00.000Z", finished_at: "2026-12-16T10:01:00.000Z", delivered_at: null }),
    lease: () => takeLease(root, "S-otra", { initiative: "otra-iniciativa" }),
    commit: async () => { await writeFile(join(root, "NUEVO.md"), "x\n", "utf8"); git("add", "NUEVO.md"); git("commit", "-q", "-m", "nuevo"); },
    "código de un run": async () => {
      const path = unitFile(paths.codeRuns, "fixture/U-002");
      await writeFile(path, (await readFile(path, "utf8")).replace(/\n$/, " \n"), "utf8");
    },
  };
  for (const [clase, cambiar] of Object.entries(cambios)) {
    await turno(root);
    assert.ok((await turno(root)).payload.reused, `${clase}: sin cambios se reutiliza`);
    await cambiar();
    assert.equal((await turno(root)).payload.reused, undefined, `${clase}: cambiar da una decisión nueva`);
  }
});

test("RD3: pasar un vencimiento del reloj da una decisión nueva, y ninguna se reutiliza más allá de su techo", async (t) => {
  const root = await proyectoGrande(t, { units: 2 });
  // Un lease ajeno que vence en un segundo: la decisión que lo vio vivo vale hasta entonces.
  await takeLease(root, "S-otra", { initiative: "fixture", now: new Date(Date.now() - LEASE_MINUTES * 60_000 + 1_000) });
  const first = await turno(root);
  const stored = await readJson(nextReusePath(root, SESSION));
  assert.ok(stored.valid_until <= Date.parse(first.payload.generated_at) + 1_500, "vale hasta que vence el lease");
  await new Promise((done) => setTimeout(done, Math.max(0, stored.valid_until - Date.now()) + 50));
  assert.equal((await turno(root)).payload.reused, undefined, "vencido el lease, se decide otra vez");
  const record = await readJson(nextReusePath(root, SESSION));
  assert.ok(record.valid_until <= Date.parse(record.decided_at) + NEXT_REUSE_MAX_MS, "nunca más allá del techo");
});

test("RD3: una decisión con efectos no se guarda, ni una consulta con veredicto de escritura, ni otra sesión la reutiliza", async (t) => {
  const root = await proyectoGrande(t, { units: 2 });
  // Un run sin latido: la decisión lo lee cortado y persistirlo es un efecto.
  await writeExternalRun(root, { schema_version: "1.0.0", run_id: "ext-rd3cut-abcdef", provider: "codex", initiative_id: "fixture", work_item_id: "fixture/U-001",
    status: "RUNNING", started_at: "2026-12-16T10:00:00.000Z", heartbeat_at: "2026-12-16T10:00:00.000Z", delivered_at: null });
  const decision = await reusableNextDecision({ project: root, sessionId: SESSION });
  assert.equal(decision.effects.stale, true);
  await decision.remember();
  assert.equal(fs.existsSync(nextReusePath(root, SESSION)), false, "con efectos no se guarda");
  await applyNextEffects(root, decision.effects);
  await turno(root);
  assert.ok((await turno(root)).payload.reused, "aplicados sus efectos, la siguiente sí");
  assert.equal((await turno(root, { writePath: "src/area-000/a.mjs" })).payload.reused, undefined, "el veredicto de escritura se calcula siempre");
  assert.equal((await reusableNextDecision({ project: root, sessionId: "S-otra-sesion" })).payload.reused, undefined, "cada sesión tiene la suya");
});

test("RD3: cada lectura de la decisión queda anotada con su firma, y cambiar cualquiera la invalida", async (t) => {
  const root = await proyectoGrande(t, { units: 4 });
  const callbacks = ["readFile", "readdir", "stat", "lstat", "access", "exists", "open", "createReadStream"];
  const originals = Object.fromEntries(callbacks.map((name) => [name, fs[name]]));
  const untracked = [];
  for (const name of callbacks) fs[name] = function spied(...args) { untracked.push(`${name} ${args[0]}`); return originals[name].apply(this, args); };
  syncBuiltinESMExports();
  let tracked;
  try { tracked = await trackInputs(() => nextDecision({ project: root, sessionId: SESSION })); } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
  assert.deepEqual(untracked, [], "la decisión sólo lee por las funciones que se anotan");
  assert.equal(tracked.reusable, true, "la decisión no lanza procesos");
  assert.ok(tracked.inputs.some(([, path]) => path.includes(`${join(".Nilo", "work", "queue")}`)), "lee el almacén de trabajo");
  assert.equal(changedInput(tracked.inputs), null);
  // Cada fichero leído, cambiado de fecha, invalida la decisión.
  const files = tracked.inputs.filter(([kind, , signature]) => kind === "content" && signature.startsWith("file:")).map(([, path]) => path);
  const future = new Date(Date.now() + 60_000);
  assert.ok(files.length > 20, "lee decenas de ficheros");
  for (const path of files) {
    fs.utimesSync(path, future, future);
    assert.equal(changedInput(tracked.inputs.filter(([, input]) => input === path)), path, `${path} cambiado invalida la decisión`);
  }
  // Lo que buscó y no estaba, al aparecer, también.
  const absent = tracked.inputs.find(([kind, path, signature]) => signature === "absent" && path.startsWith(root));
  if (absent) {
    await writeFile(absent[1], "{}\n", "utf8").catch(() => {});
    if (fs.existsSync(absent[1])) assert.equal(changedInput(tracked.inputs), absent[1]);
    await rm(absent[1], { force: true });
  }
});

test("RD3: renovar un lease que no ha pasado de media vida no reescribe nada", async (t) => {
  const root = await proyectoGrande(t, { units: 2 });
  const now = new Date();
  await takeLease(root, SESSION, { initiative: "fixture", now });
  const leasesFile = join(harnessPaths(root).runtime, "relay", "leases.json");
  const before = fs.statSync(leasesFile).mtimeMs;
  assert.deepEqual(await renewLeases(root, SESSION, { now: new Date(now.getTime() + 60_000) }), [], "a media vida no se renueva");
  assert.deepEqual((await takeLease(root, SESSION, { initiative: "fixture", now: new Date(now.getTime() + 60_000) })).held, true);
  assert.equal(fs.statSync(leasesFile).mtimeMs, before, "ni renovar ni tomar el propio lease lo reescriben");
  const later = new Date(now.getTime() + (LEASE_MINUTES * 60_000) / 2 + 1_000);
  assert.deepEqual(await renewLeases(root, SESSION, { now: later }), ["fixture"], "pasada media vida se renueva");
  assert.equal((await liveLeases(root, { now: later })).fixture.expires_at, new Date(later.getTime() + LEASE_MINUTES * 60_000).toISOString());
});
