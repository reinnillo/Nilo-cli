import { join } from "node:path";
import { canonicalJson, sha256, writeTextAtomic } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { readFile } from "node:fs/promises";
import { p, t, toOwner } from "#core/texts";
import { unitLocation } from "#work/unit-storage";
import { readHumanGate } from "#work/human-gate";
import { EXPLORATION_GROUPS, FINDING_SEVERITIES, listExplorationFindings, ofMachine } from "#knowledge/findings-ledger";
import { currentRun, readRuns, updateRun } from "#knowledge/exploration-runs";

/**
 * `EXPLORACION.md` (S2, 18.0.0): el informe de la exploración, en la raíz de la
 * instalación. Se genera de los hallazgos y de lo que respondió el propietario,
 * nunca se escribe a mano: lo que dice es lo que el registro prueba.
 *
 * Va en español de todos los días, con lo urgente primero: los problemas reales
 * (caídas, duplicados y seguridad), lo limpiado, lo que espera decisión, lo no
 * verificado con lo que faltó, y las mejoras por gravedad. Cada hallazgo sale
 * una vez, con su estado: lo limpiado, los problemas y las mejoras en su sección
 * aunque esperen decisión, y en ésta lo demás que la espera. Lo que hay en el
 * equipo y no es del proyecto va aparte, sin gravedad (EI2, 1.8.0). Repetir la exploración compara
 * con la corrida anterior y marca lo resuelto.
 */

export const REPORT_FILE = "EXPLORACION.md";

const PROBLEM_CLASSES = new Set(["caida-o-exposicion", "duplicado"]);
/** Lo que nadie comprobó no es un problema, tampoco si es de seguridad (EI3, 1.8.0): va en su sección con lo que faltó. */
const isProblem = (finding) => PROBLEM_CLASSES.has(finding.class) || (finding.category === "seguridad" && !["falsa-alarma", "no-verificado"].includes(finding.class));
const bySeverity = (left, right) => FINDING_SEVERITIES.indexOf(left.severity) - FINDING_SEVERITIES.indexOf(right.severity)
  || left.id.localeCompare(right.id);
const SEVERITY = toOwner(() => Object.freeze({ critica: t("crítica"), alta: t("alta"), media: t("media"), baja: t("baja") }));
const keyOf = (finding) => `${finding.category ?? finding.dimension}|${finding.subject.trim().toLowerCase()}`;

/** El estado de un hallazgo para el propietario: de su pregunta, su respuesta y su unit de limpieza. */
async function stateOf(root, finding, gate) {
  if (finding.cleanup_unit) {
    const status = (await unitLocation(root, finding.cleanup_unit, { archived: true }))?.item?.status ?? null;
    return status === "DONE" ? "cleaned" : "cleaning";
  }
  if (finding.gate) {
    const question = gate.questions.find((entry) => entry.id === finding.gate.question_id);
    if (!question?.answer) return "awaiting";
  }
  return finding.decision ?? "open";
}

const STATE_TEXT = toOwner(() => Object.freeze({ awaiting: t("Espera tu decisión."), cleaning: t("Autorizado: la limpieza está en curso."), cleaned: t("Limpiado."),
  denied: t("No lo autorizaste: se queda como está."), approved: t("Aprobada: entra como pedido al trabajo."), later: t("Para más adelante."),
  dropped: t("Descartada."), authorized: t("Autorizado."), open: "" }));

function line(finding, state) {
  const consequence = finding.consequence && ["awaiting", "denied"].includes(state) ? t` Si se hace: ${finding.consequence.replace(/[.\s]+$/, "")}.` : "";
  const request = finding.request ? t` Pedido: ${finding.request}.` : "";
  return `- **${finding.title.replace(/[.\s]+$/, "")}**${finding.severity ? ` (${SEVERITY[finding.severity]})` : ""}. ${finding.proof.replace(/[.\s]+$/, "")}.${consequence} ${STATE_TEXT[state] ?? ""}${request}`
    .replace(/\s+$/, "");
}

const lacking = (finding) => (finding.missing ? t` Faltó: ${finding.missing.replace(/[.\s]+$/, "")}.` : "");

function section(title, entries, empty) {
  return [`## ${title}`, "", ...(entries.length ? entries : [empty]), ""];
}

/** Lo que el informe se deriva: los hallazgos de la corrida con su estado, y la anterior para comparar. */
async function reportModel(root, run) {
  const gate = await readHumanGate(root, run.initiative);
  const findings = [];
  for (const finding of await listExplorationFindings(root, { run: run.id })) findings.push({ finding, state: await stateOf(root, finding, gate) });
  const previous = run.previous ? await listExplorationFindings(root, { run: run.previous }) : null;
  return { findings, previous };
}

export const renderReport = (run, { findings, previous }, generatedAt = new Date().toISOString()) => toOwner(() => {
  const placed = new Set();
  const take = (predicate) => findings.filter((entry) => !placed.has(entry.finding.id) && predicate(entry))
    .sort((left, right) => bySeverity(left.finding, right.finding)).map((entry) => { placed.add(entry.finding.id); return line(entry.finding, entry.state); });
  const machine = findings.filter((entry) => ofMachine(entry.finding)).map((entry) => { placed.add(entry.finding.id); return `${line(entry.finding, entry.state)}${lacking(entry.finding)}`; });
  const cleaned = take(({ state }) => state === "cleaned");
  const problems = take(({ finding }) => isProblem(finding));
  // Una mejora sale entre las mejoras con su estado, también si espera decisión.
  const improvements = take(({ finding }) => finding.class === "mejora");
  const awaiting = take(({ state }) => state === "awaiting");
  const unverified = findings.filter((entry) => !placed.has(entry.finding.id) && entry.finding.class === "no-verificado").sort((left, right) => bySeverity(left.finding, right.finding))
    .map((entry) => { placed.add(entry.finding.id); return `${line(entry.finding, entry.state)}${lacking(entry.finding)}`; });
  const rest = take(() => true);
  const skipped = (run.skipped ?? []).map(({ group, why }) => t`- **${EXPLORATION_GROUPS[group].title}**: no se miró, ${why}.`);
  const lines = [t("# Exploración del proyecto"), "",
    t(p`Lo genera Nilo de los hallazgos de la exploración ${run.id} (${generatedAt.slice(0, 10)}), cada uno con su prueba contra lo que corre. `,
      "No se edita a mano: lo regenera nilo explore:report."), "",
    ...section(t("Problemas reales"), problems, t("Ninguna caída, duplicado ni problema de seguridad probado.")),
    ...section(t("Lo limpiado"), cleaned, t("Nada todavía.")),
    ...section(t("Lo que espera decisión"), awaiting, t("Nada: el propietario respondió todo lo que se le preguntó.")),
    ...section(t("Lo no verificado"), [...unverified, ...skipped], t("Todo lo que se miró se pudo probar.")),
    ...section(t("Mejoras, por gravedad"), improvements, t("Ninguna.")),
    ...(rest.length ? section(t("Lo demás"), rest, "") : []),
    ...(machine.length ? section(t("En tu equipo, fuera del proyecto"), [t("Está en esta máquina y el proyecto no lo usa: es un dato, y Nilo no propone nada sobre ello."), "", ...machine], "") : [])];
  if (previous) {
    const current = new Map(findings.map((entry) => [keyOf(entry.finding), entry]));
    const watched = previous.filter((finding) => finding.class !== "falsa-alarma" && !ofMachine(finding) && (finding.mutates || isProblem(finding) || finding.class === "mejora"));
    const resolved = watched.filter((finding) => !current.has(keyOf(finding)) || current.get(keyOf(finding)).state === "cleaned");
    const still = watched.filter((finding) => !resolved.includes(finding));
    lines.push(t`## Frente a la exploración anterior (${run.previous})`, "",
      ...(resolved.length ? resolved.map((finding) => t`- Resuelto: ${finding.title.replace(/[.\s]+$/, "")}.`) : [t("- Nada de lo anterior se resolvió todavía.")]),
      ...still.map((finding) => t`- Sigue: ${finding.title.replace(/[.\s]+$/, "")}.`), "");
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
});

/** La huella de lo que el informe dice: si cambia, el informe quedó viejo. */
const digestOf = (run, { findings, previous }) => sha256(canonicalJson({ run: run.id, findings, previous: previous?.map((finding) => finding.id) ?? null }));

/** `nilo explore:report`: genera el informe de la corrida en curso y anota su huella en la corrida. */
export async function writeExplorationReport({ project = "." } = {}) {
  const root = await resolveProject(project);
  const run = await currentRun(root);
  if (!run) throw new Error(t("EXPLORE-NO-RUN: no hay exploración; ábrela con nilo explore"));
  const model = await reportModel(root, run);
  const text = renderReport(run, model);
  await writeTextAtomic(join(root, REPORT_FILE), text);
  await updateRun(root, run.id, { report: { file: REPORT_FILE, sha256: sha256(text), model_sha256: digestOf(run, model), generated_at: new Date().toISOString() } });
  return { file: REPORT_FILE, run: run.id, findings: model.findings.length };
}

/**
 * El estado del informe: si existe y si lo que dice sigue siendo lo que el
 * registro prueba. `next` lo lee para la exploración obligatoria (F1).
 */
export async function reportStatus(root) {
  const runs = await readRuns(root);
  const reported = [...runs].reverse().find((run) => run.report);
  const present = await exists(join(root, REPORT_FILE));
  if (!reported || !present) return { exists: present && Boolean(reported), stale: false, run: reported?.id ?? null };
  const current = runs.at(-1);
  const edited = sha256(await readFile(join(root, REPORT_FILE))) !== reported.report.sha256;
  const stale = current.id !== reported.id || edited || digestOf(current, await reportModel(root, current)) !== reported.report.model_sha256;
  return { exists: true, stale, edited, run: reported.id };
}
