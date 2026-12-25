import { t } from "#core/texts";
import { memoryEntries, writeMemory, MEMORY_DESCRIPTION_MAX } from "#knowledge/memory";
import { listExplorationFindings, DIMENSIONS, ofMachine } from "#knowledge/findings-ledger";
import { listProbes } from "#knowledge/probes";
import { addQualityValidation, listQualityValidations } from "#quality/quality-validations";
import { configureDeploy, deployCommand } from "#execution/deploy";
import { readUiPaths, uiPathsCommand } from "#work/ui-paths";

/**
 * Las salidas de la exploración (S1, 18.0.0): lo descubierto llega a donde el
 * flujo lo lee. Hasta 17.0.0 las validaciones y el despliegue los declaraba el
 * planner a mano, la memoria no la llenaba nadie y cada unit volvía a
 * descubrir lo mismo.
 *
 * - Una entrada de memoria por dimensión con hallazgos, citando sus fuentes
 *   (las rutas de su evidencia y el registro de cada sonda) con su hash, y un
 *   mapa de la topología en la línea del índice que cada sesión carga. Lo del
 *   equipo no entra: no es del proyecto (EI2, 1.8.0).
 * - Lo que un hallazgo vigente descubrió (`discovered`): la validación que el
 *   proyecto corre, su comando de despliegue y las rutas de su interfaz. Nunca
 *   pisa lo declarado: lo que ya hay y difiere se informa, no se cambia.
 */

const probeRecord = (id) => `.Nilo/exploration/probes/${id}.json`;
const sourcesOf = (findings) => [...new Set(findings.flatMap((finding) => finding.evidence.map((entry) => (entry.probe ? probeRecord(entry.probe) : entry.file))))].sort();
const clip = (text) => (text.length > MEMORY_DESCRIPTION_MAX ? `${text.slice(0, MEMORY_DESCRIPTION_MAX - 1)}…` : text);

/** El mapa de la topología: los repos, los contenedores y los puertos que probó la corrida. */
async function topology(root, findings) {
  const cited = new Set(findings.flatMap((finding) => finding.evidence.filter((entry) => entry.probe).map((entry) => entry.probe)));
  const probes = (await listProbes(root)).filter((probe) => probe.status === "ok" && (cited.has(probe.id) || probe.type === "inventory"));
  const latest = (type) => probes.filter((probe) => probe.type === type).at(-1) ?? null;
  const parts = [];
  const inventory = latest("inventory");
  if (inventory) parts.push(`repos ${inventory.summary.repositories.map((repo) => repo.path).join(", ") || t("ninguno")}`);
  const containers = latest("containers");
  if (containers) parts.push(t`contenedores ${containers.summary.containers.map((entry) => `${entry.name} (${entry.state})`).join(", ") || t("ninguno")}`);
  const ports = latest("ports");
  if (ports) parts.push(t`puertos ${ports.summary.listening.join(", ") || t("ninguno")}`);
  return { line: parts.length ? t`Mapa del ecosistema: ${parts.join("; ")}` : null, sources: [inventory, containers, ports].filter(Boolean).map((probe) => probeRecord(probe.id)) };
}

export async function explorationOutputs(root, runId) {
  const findings = (await listExplorationFindings(root, { run: runId })).filter((finding) => finding.class !== "falsa-alarma" && !ofMachine(finding));
  const memory = [];
  for (const dimension of Object.keys(DIMENSIONS)) {
    const own = findings.filter((finding) => finding.dimension === dimension);
    if (!own.length) continue;
    const problems = own.filter((finding) => !["vigente", "mejora", "no-verificado"].includes(finding.class)).length;
    const improvements = own.filter((finding) => finding.class === "mejora").length;
    const name = `exploracion-${dimension}`;
    await writeMemory({ project: root, name, type: "project", paths: sourcesOf(own),
      description: clip(t`${DIMENSIONS[dimension].title} (exploración ${runId}): ${own.length} hallazgos, ${problems} problemas, ${improvements} mejoras`),
      body: [t`Lo que la exploración ${runId} probó (nilo explore:findings da el detalle de cada uno):`, "",
        ...own.map((finding) => `- ${finding.id} · ${finding.title} (${finding.class}, ${finding.severity}). ${finding.proof}. ${finding.impact}`)].join("\n") });
    memory.push(name);
  }
  const map = await topology(root, findings);
  if (map.line) {
    await writeMemory({ project: root, name: "exploracion-mapa", type: "project", description: clip(map.line), paths: map.sources,
      body: t`${map.line}.\n\nSale de las sondas de la exploración ${runId}; repítela con nilo explore cuando cambie el ecosistema.` });
    memory.push("exploracion-mapa");
  }

  const discovered = findings.filter((finding) => finding.class === "vigente" && finding.discovered);
  const validations = { added: [], kept: [] };
  const known = new Set((await listQualityValidations(root)).validations.map((entry) => entry.id));
  for (const { discovered: { validation }, id } of discovered.filter((finding) => finding.discovered.validation)) {
    if (known.has(validation.id)) { validations.kept.push(validation.id); continue; }
    await addQualityValidation({ project: root, id: validation.id, category: validation.category, scope: `exploracion:${id}`, command: validation.command, apply: true });
    known.add(validation.id);
    validations.added.push(validation.id);
  }
  let deploy = null;
  const deploys = [...new Set(discovered.map((finding) => finding.discovered.deploy_command).filter(Boolean))];
  if (deploys.length) {
    const current = await deployCommand(root);
    if (deploys.length > 1) deploy = { status: "ambiguous", found: deploys, kept: current };
    else if (current === null) deploy = { status: "configured", command: (await configureDeploy({ project: root, command: deploys[0] })).command };
    else deploy = current === deploys[0] ? { status: "kept", command: current } : { status: "differs", declared: current, found: deploys[0] };
  }
  let ui = null;
  const found = [...new Set(discovered.flatMap((finding) => finding.discovered.ui_paths ?? []))];
  if (found.length) {
    const current = await readUiPaths(root);
    const added = found.filter((path) => !current.includes(path));
    ui = added.length ? { status: "added", added, paths: (await uiPathsCommand({ project: root, paths: [...current, ...added] })).paths } : { status: "kept", paths: current };
  }
  return { memory, validations, deploy, ui_paths: ui, index_entries: (await memoryEntries(root)).length };
}
