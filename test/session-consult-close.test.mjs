import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { setSessionPurpose } from "#agents/session-purpose";
import { addNote } from "#knowledge/notes";
import { pauseStreams, resumeStream } from "#work/stream-pause";
import { listStreams } from "#work/work-plan";
import { nextAction } from "#work/next";
import { projectView } from "#view/project-view";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-consulta-cierre-${process.pid}`);
const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

const unit = (initiativeId, goal, stream) => ({ initiativeId, stream, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator",
  risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
  phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

/** Dos frentes en curso (Real Estate y Finance) y una sesión que viene a consultar. */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-consulta-cierre-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Consulta" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, ...unit("inmuebles-fichas", "fichas de inmuebles", { id: "real-estate", title: "Real Estate" }) });
  await addAuthorizedWorkItem({ project: root, ...unit("nominas-cierre", "cierre contable", { id: "finance", title: "Finance" }) });
  await mkdir(join(root, "facturas"), { recursive: true });
  await writeFile(join(root, "facturas", "proxy.mjs"), "export const timeout = 30_000;\n", "utf8");
  await sessionHook({ project: root, host: "claude", env: {}, input: { hook_event_name: "SessionStart", session_id: "S-CONSULTA", source: "startup" } });
  await setSessionPurpose({ project: root, sessionId: "S-CONSULTA", purpose: "consult", env: {} });
  return root;
}

const states = async (root) => Object.fromEntries((await listStreams(root)).map((stream) => [stream.id, stream.paused ? "pausado" : "activo"]));

test("SES2: una consulta que destapa algo grave pasa a un frente nuevo con lo investigado, pausa los demás en un paso y la misma sesión lo trabaja", async (t) => {
  const root = await fixture(t);
  // La consulta sabe cómo termina: el resumen de next le da las tres salidas que ofrece al propietario.
  const why = (await nextAction({ project: root, sessionId: "S-CONSULTA" })).session_purpose.why;
  assert.match(why, /nada, una nota con lo investigado \(note:add\) o trabajo/);
  assert.match(why, /stream:pause --all --except/);
  // Lo investigado en la consulta queda en una nota, con su fuente.
  const note = await addNote({ project: root, title: "El proxy corta las exportaciones grandes", kind: "error", paths: ["facturas/proxy.mjs"],
    body: "Las exportaciones de más de 30 s fallan: el timeout del proxy está fijo en 30 s y no se puede configurar." });
  const noteId = note.note?.id ?? note.id;
  assert.match(noteId, /^N-\d{3,}$/);

  // El propietario dice que va primero: la sesión pasa a trabajo y el frente nuevo nace de lo investigado.
  await setSessionPurpose({ project: root, sessionId: "S-CONSULTA", purpose: "work", env: {} });
  const urgent = await addAuthorizedWorkItem({ project: root, ...unit("proxy-timeout", "timeout configurable del proxy",
    { id: "incidente-proxy", title: "Incidente del proxy", summary: "El timeout fijo del proxy corta las exportaciones grandes", note: noteId }) });
  const origin = (await listStreams(root)).find((stream) => stream.id === "incidente-proxy").origin;
  assert.equal(origin.note, noteId, "stream:list enseña de dónde nace");
  assert.equal(origin.summary, "El timeout fijo del proxy corta las exportaciones grandes");

  // Hasta 1.3.0 había que pausar frente a frente: ahora, todos los activos salvo el nuevo, en un paso.
  const paused = await pauseStreams({ project: root, all: true, except: "incidente-proxy", reason: "El proxy va primero", sessionId: "S-CONSULTA", env: {} });
  assert.deepEqual(paused.paused.map((stream) => stream.id).sort(), ["finance", "real-estate"]);
  assert.equal(paused.kept, "incidente-proxy");
  assert.deepEqual(await states(root), { finance: "pausado", "incidente-proxy": "activo", "real-estate": "pausado" });

  await setSessionPurpose({ project: root, sessionId: "S-CONSULTA", purpose: "work", stream: "incidente-proxy", env: {} });
  assert.equal((await nextAction({ project: root, sessionId: "S-CONSULTA" })).active?.unit_id, urgent.id, "la misma sesión trabaja lo urgente");
  const shown = (await projectView(root)).work.initiatives.find((initiative) => initiative.id === "proxy-timeout");
  assert.deepEqual(shown.origin, { stream: "incidente-proxy", stream_title: "Incidente del proxy",
    summary: "El timeout fijo del proxy corta las exportaciones grandes", note: noteId, sources: [] }, "la vista enseña el origen");

  // Se deshace frente a frente.
  await resumeStream({ project: root, stream: "finance", env: {} });
  assert.deepEqual(await states(root), { finance: "activo", "incidente-proxy": "activo", "real-estate": "pausado" });
});

test("SES2: el origen de un frente cita sus fuentes con su contenido y rechaza lo que no lo respalda; --all va solo o con --except", async (t) => {
  const root = await fixture(t);
  await setSessionPurpose({ project: root, sessionId: "S-CONSULTA", purpose: "work", env: {} });
  await addAuthorizedWorkItem({ project: root, ...unit("proxy-fuentes", "timeout del proxy",
    { id: "proxy-fuentes", title: "Proxy con fuentes", summary: "El timeout fijo del proxy", sources: ["facturas/proxy.mjs"] }) });
  const [source] = (await listStreams(root)).find((stream) => stream.id === "proxy-fuentes").origin.sources;
  assert.equal(source.path, "facturas/proxy.mjs");
  assert.match(source.sha256, /^[0-9a-f]{64}$/);

  const declare = (id, extra) => addAuthorizedWorkItem({ project: root, ...unit(`${id}-x`, "algo", { id, title: "Frente de prueba", ...extra }) });
  await assert.rejects(declare("sin-nota", { note: "N-999" }), /NOTE-/);
  await assert.rejects(declare("nota-mal", { note: "nota uno" }), /STREAM-INVALID: note/);
  await assert.rejects(declare("fuente-falta", { sources: ["facturas/no-existe.mjs"] }), /STREAM-SOURCE-MISSING/);
  await assert.rejects(declare("fuente-secreta", { sources: [".env"] }), /STREAM-SOURCE-SENSITIVE/);

  await assert.rejects(pauseStreams({ project: root, all: true, streams: "finance", env: {} }), /STREAM-PAUSE-SCOPE/);
  await assert.rejects(pauseStreams({ project: root, streams: "finance", except: "real-estate", env: {} }), /STREAM-PAUSE-SCOPE/);
  await assert.rejects(pauseStreams({ project: root, all: true, except: "inexistente", env: {} }), /STREAM-UNKNOWN/);
  // Por la CLI, como lo corre el agente cuando el propietario lo confirma.
  const cli = spawnSync(process.execPath, [bin, "stream:pause", "--project", root, "--all", "--except", "proxy-fuentes", "--reason", "Va primero"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).paused.map((stream) => stream.id).sort(), ["finance", "real-estate"]);
});
