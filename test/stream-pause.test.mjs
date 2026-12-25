import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { absenceReport } from "#agents/relay";
import { partState } from "#hub/parts";
import { claimWorkItem } from "#work/claims";
import { generateCurrent } from "#work/handoff";
import { nextAction } from "#work/next";
import { pauseStreams, resumeStream } from "#work/stream-pause";
import { pausedInitiatives } from "#work/stream-paused";
import { unitFile } from "#work/unit-ref";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { listStreams } from "#work/work-plan";
import { projectView } from "#view/project-view";
import { validateProject } from "#validation/validate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-pausa-${process.pid}`);

const ESTATE = "inmuebles-fichas";
const FINANCE = "nominas-cierre";
const unit = (initiativeId, goal, stream) => ({ initiativeId, stream, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator",
  risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
  phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

/** Real Estate a medias (una unit IN_PROGRESS con su claim vencido) y Finance recién planificado. */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-pausa-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Pausa" }));
  const root = await resolveProject(created);
  const estate = await addAuthorizedWorkItem({ project: root, ...unit(ESTATE, "fichas de inmuebles", { id: "real-estate", title: "Real Estate" }) });
  const finance = await addAuthorizedWorkItem({ project: root, ...unit(FINANCE, "cierre contable", { id: "finance", title: "Finance" }) });
  await updateWorkItem(root, estate.id, { status: "IN_PROGRESS" });
  await claimWorkItem({ project: root, id: estate.id, owner: "orchestrator", role: "orchestrator", ttlSeconds: 60 });
  const claimPath = unitFile(join(harnessPaths(root).runtime, "claims"), estate.id);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, expires_at: "2000-01-01T00:00:00.000Z" }));
  await generateCurrent(root);
  return { root, estate, finance };
}

test("FRE2: un frente en pausa sale de next, de CURRENT.json y de la autonomía para todas las sesiones, se ve en pausa y vuelve como quedó", async (t) => {
  const { root, estate, finance } = await fixture(t);
  // Hasta FRE1 lo que estaba a medias seguía siendo lo siguiente para cualquier sesión, y no había forma de pausarlo.
  assert.equal((await nextAction({ project: root })).active?.unit_id, estate.id);

  const paused = await pauseStreams({ project: root, streams: "real-estate", reason: "Urgencia de Finance", sessionId: "S-PROP", env: {} });
  assert.deepEqual(paused.paused.map(({ id, title, progress, reason }) => ({ id, title, progress, reason })),
    [{ id: "real-estate", title: "Real Estate", progress: "0/1", reason: "Urgencia de Finance" }]);
  const payload = await nextAction({ project: root });
  assert.equal(payload.active?.unit_id, finance.id, "la sesión sin foco recibe el otro frente");
  assert.deepEqual(payload.paused_streams.map((stream) => [stream.id, stream.progress]), [["real-estate", "0/1"]]);
  assert.equal(JSON.parse(await readFile(harnessPaths(root).current, "utf8")).work_item_id, finance.id, "CURRENT.json se rehace al pausar");
  assert.deepEqual((await validateProject(root)).errors.filter((error) => /current/.test(error)), []);
  // La desatendida con el frente en su lista no lo trabaja.
  const unattended = await nextAction({ project: root, scope: [ESTATE] });
  assert.notEqual(unattended.active?.initiative_id, ESTATE);
  assert.deepEqual([...(await pausedInitiatives(root)).keys()], [ESTATE]);
  // Se ve en pausa: report, stream:list, la vista y la parte compartida del hub.
  assert.equal((await absenceReport({ project: root })).paused_streams[0].id, "real-estate");
  assert.equal((await listStreams(root)).find((stream) => stream.id === "real-estate").status, "paused");
  const view = await projectView(root);
  assert.equal(view.work.initiatives.find((entry) => entry.id === ESTATE).paused.reason, "Urgencia de Finance");
  assert.equal((await partState(root, { initiative: ESTATE }, { env: {} })).state, "paused");

  await resumeStream({ project: root, stream: "real-estate", env: {} });
  assert.equal((await nextAction({ project: root })).active?.unit_id, estate.id, "retomar lo devuelve donde quedó");
  assert.equal((await getWorkItem(root, estate.id)).item.status, "IN_PROGRESS", "la pausa no toca sus units");
  assert.equal((await nextAction({ project: root })).paused_streams, undefined);
  await assert.rejects(resumeStream({ project: root, stream: "real-estate", env: {} }), /STREAM-NOT-PAUSED/);
});

test("FRE2: pausar y retomar son del propietario: una sesión desatendida no puede, y un frente que no existe se dice", async (t) => {
  const { root } = await fixture(t);
  await assert.rejects(pauseStreams({ project: root, streams: "real-estate", env: { [UNATTENDED_ENV]: "S-DESATENDIDA" } }), /sesión desatendida|desatendid/);
  await assert.rejects(pauseStreams({ project: root, streams: "no-existe", env: {} }), /STREAM-UNKNOWN.*stream:assign/);
  await assert.rejects(pauseStreams({ project: root, streams: "", env: {} }), /STREAM-REQUIRED/);
  await pauseStreams({ project: root, streams: "real-estate,finance", env: {} });
  assert.equal((await nextAction({ project: root })).active, null, "con todo en pausa no hay trabajo");
  await assert.rejects(resumeStream({ project: root, stream: "finance", env: { [UNATTENDED_ENV]: "S-DESATENDIDA" } }), /desatendid/);
});

test("FRE2: lo reclamado de un frente en pausa termina su paso y lo dice, sin abrir nada nuevo del frente", async (t) => {
  const { root, estate } = await fixture(t);
  await claimWorkItem({ project: root, id: estate.id, owner: "dev-fichas", role: "orchestrator", ttlSeconds: 600 });
  await pauseStreams({ project: root, streams: "real-estate", env: {} });
  const payload = await nextAction({ project: root });
  const [stream] = payload.paused_streams;
  assert.deepEqual(stream.live_claims, [{ unit: estate.id, owner: "dev-fichas", role: "orchestrator" }]);
  assert.match(stream.claims_why, /terminan el paso en curso/);
  assert.notEqual(payload.active?.unit_id, estate.id, "ni se abre nada nuevo del frente");
  assert.equal(stream.resume, "nilo stream:resume --stream real-estate");
});
