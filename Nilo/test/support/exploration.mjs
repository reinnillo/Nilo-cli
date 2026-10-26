import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "#agents/agents";
import { claimWorkItem } from "#work/claims";
import { recordRoleOutcome } from "#work/history";
import { recordProbe } from "#knowledge/probes";
import { recordExplorationFinding } from "#knowledge/findings-ledger";
import { startExploration } from "#knowledge/explore";

/** Fixtures de la exploración (18.0.0): una corrida con sus exploradores entregados y su clasificador con claim. */
export const PLANNER = "clasificador-a";

let sequence = 0;
export async function probe(root, type, summary) {
  sequence += 1;
  return (await recordProbe(root, { schema_version: "1.0.0", id: `${type}-${String(sequence).padStart(8, "0")}`, type, host: "local", platform: "linux",
    params: {}, started_at: new Date().toISOString(), status: "ok", reason: null, exit_code: 0, output: `salida ${sequence}`, summary })).id;
}

/** Una exploración con sus exploradores entregados y hallazgos de cada forma: dos que mutan, una mejora y uno que no pide nada. */
export async function classifiedFixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-gate-explorar-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "web", "dist.prev-1"), { recursive: true });
  await writeFile(join(created, "web", "dist.prev-1", "index.html"), "<html></html>\n", "utf8");
  await mkdir(join(created, "infra"), { recursive: true });
  await writeFile(join(created, "infra", "app.conf"), "server { location /old { proxy_pass http://127.0.0.1:4000; } }\n", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Gate", scm: "none" }));
  const root = await resolveProject(created);
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true });
  const opened = await startExploration({ project: root, sessionId: session.session_id });
  const usage = await probe(root, "usage", { in_use: false });
  const ports = await probe(root, "ports", { listening: [80, 3000] });
  const proxy = await probe(root, "proxy", { routes: [{ location: "/old", ports: [4000], listening: false }] });
  const findings = {};
  findings.resto = (await recordExplorationFinding({ project: root, input: { dimension: "operacion", category: "resto", class: "vigente", severity: "baja",
    subject: "web/dist.prev-1", title: "Una copia vieja de la web sigue guardada", proof: "Nadie la usa y es igual a una versión de hace un año",
    consequence: "Nada deja de funcionar y el repositorio queda más limpio", impact: "web/dist.prev-1 ocupa 40 MB", action: "git rm -r web/dist.prev-1",
    mutates: true, effect: "repositorio", deletes: true, paths: ["web/dist.prev-1"], evidence: [{ probe: usage }, { source: "web/dist.prev-1/index.html:1" }] } })).finding;
  findings.ruta = (await recordExplorationFinding({ project: root, input: { dimension: "topologia", category: "ruta-del-proxy", class: "caida-o-exposicion",
    severity: "alta", subject: "location /old", title: "Una dirección vieja de la web lleva a un servicio apagado",
    proof: "La dirección apunta a un servicio que ya no responde", consequence: "Quien la visite dejará de ver un error y recibirá la página principal",
    impact: "location /old → 127.0.0.1:4000 sin listener", action: "quitar location /old de infra/app.conf y recargar nginx",
    mutates: true, effect: "produccion", paths: ["infra/app.conf"], smoke: ["https://app.example/", "https://app.example/old"], evidence: [{ probe: proxy }, { probe: ports }] } })).finding;
  findings.mejora = (await recordExplorationFinding({ project: root, input: { dimension: "pruebas", category: null, class: "mejora", severity: "alta",
    subject: "pruebas de punta a punta", title: "No hay pruebas que recorran la aplicación entera", proof: "El repositorio sólo tiene pruebas sueltas",
    impact: "sin e2e", action: "añadir playwright", evidence: [{ probe: ports }] } })).finding;
  findings.vigente = (await recordExplorationFinding({ project: root, input: { dimension: "arquitectura", class: "vigente", severity: "baja",
    subject: "servicios", title: "La web y la API corren en la misma máquina", proof: "Las dos escuchan en ella", impact: "80 y 3000", action: "ninguna",
    discovered: { validation: { id: "suite-web", category: "unit", command: "npm test" }, deploy_command: "npm run deploy", ui_paths: ["web/src/**"] },
    evidence: [{ probe: ports }] } })).finding;
  for (const { unit } of opened.explorers) {
    await claimWorkItem({ project: root, id: unit, owner: "explorador", role: "planner" });
    await recordRoleOutcome({ project: root, id: unit, role: "planner", outcome: "COMPLETED", agentId: "explorador" });
  }
  await createDelegation({ project: root, sessionId: session.session_id, id: opened.planning_unit, role: "planner", agentId: PLANNER, mode: "sequential",
    objective: "Clasificar los hallazgos de la exploración" });
  const claim = await claimWorkItem({ project: root, id: opened.planning_unit, owner: PLANNER, role: "planner" });
  return { root, session, opened, findings, claim };
}

