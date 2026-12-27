import { p, t } from "#core/texts";
import { runAuditSuite, withArchitectureFailures } from "#execution/code-run";
import { deliveredPaths } from "#quality/candidate-plan";
import { checkEnforced, listArchitectureContracts, misplacedPaths, placementAdvisory, protectedWriter, provisionalContracts } from "#quality/architecture";
import { getWorkItem } from "#work/work-items";
import { affectedBy, buildWorkspaceGraph, scopeAffected } from "#execution/workspace-graph";
import { outputPlace } from "#work/command-outputs";

/**
 * La arquitectura elegida, absoluta al entregar (A4, 22.8.0): el `check` del
 * contrato de cada app que el bloque toca, o que depende de lo que toca (BL1,
 * 1.3.0), corre una vez en el árbol aislado del bloque, y una violación nueva reprueba a las units que la tocan sea cual sea su
 * riesgo, también en un bloque que cierra su aceptación sin auditor. No depende
 * del juicio de nadie: es la herramienta de la arquitectura ejecutada.
 *
 * Lo existente no reprueba: está en el registro de la herramienta, que la propia
 * herramienta lee. Que ese registro crezca sí reprueba (el trinquete); que
 * encoja queda en el veredicto.
 */

const tail = (output) => String(output ?? "").trim().split(/\r?\n/).slice(-8).join(" | ").slice(0, 800);

/** La unit con su initiative y sus rutas entregadas, una vez por bloque. */
async function blockUnits(root, units, runs) {
  return Promise.all(units.map(async (unit) => {
    const { item, initiative_id: initiative } = await getWorkItem(root, unit);
    const run = runs.get(unit).run;
    return { unit, item, initiative, run, paths: deliveredPaths(run), weight: deliveryWeightOf(run) };
  }));
}

/** Lo que creó la entrega (T1, 22.8.0): las rutas nuevas, que son las que juzga la colocación. */
const createdPaths = (weight) => weight.filter((file) => file.status === "created").map((file) => file.path);

/** El peso de la última entrega del run: lo que pesaba y pesa cada ruta (T1). */
function deliveryWeightOf(run) {
  const last = [...(run.debug_rounds ?? []), ...(run.rounds ?? []).map((round) => round.developer)].filter(Boolean)
    .sort((left, right) => String(left.recorded_at).localeCompare(String(right.recorded_at))).at(-1);
  return last?.weight ?? [];
}

function checkFailure(contract, result) {
  return { check: t`arquitectura de la app ${contract.app} (ARCHITECTURE-CHECK-FAILED)`, cause: result.cause ?? "architecture",
    expected: t`${contract.check.command} (en ${contract.check.cwd}) termina en verde: ninguna violación nueva de ${contract.architecture}`,
    observed: `exit ${result.exit_code}: ${tail(result.stderr || result.stdout) || t("sin salida")}`,
    evidence: t`comprobación del contrato de arquitectura ejecutada por Nilo en el árbol del bloque (${contract.check.tool})` + outputPlace(result),
    constraint: t`el contrato de arquitectura de ${contract.app}, que eligió el propietario: ${contract.rules.join("; ")}`,
    recommendation: t("corrige la violación dentro de tu reserva siguiendo el contrato (dónde va cada cosa y qué puede importar qué; nilo architecture:show ",
      p`--app ${contract.app}); no edites la configuración de la herramienta ni su registro, que están protegidos. Si la tarea no cabe en el contrato, escálala`) };
}

function baselineGrowth(contract, file) {
  return { check: t`registro de lo existente de ${contract.app} (ARCHITECTURE-CHECK-FAILED)`, cause: "architecture",
    expected: t`${contract.baseline} sólo encoge: lo nuevo cumple el contrato desde el primer cambio`,
    observed: t`pasó de ${file.lines_before} a ${file.lines_after} líneas`,
    constraint: t("el registro de violaciones conocidas es un trinquete: no se amplía"),
    recommendation: t`deja ${contract.baseline} como estaba y corrige lo nuevo para que cumpla el contrato` };
}

/**
 * Los veredictos del bloque con su arquitectura: `judged` (`[{ unit, judgement }]`)
 * con los fallos de cada app sumados a las units que la tocan, y lo que encogió
 * el registro. Rige el `check` de un contrato cuya adopción llegó a DONE y, antes,
 * en el bloque de su propia adopción.
 *
 * Mientras una app espera su pregunta de arquitectura (AQ2, 1.4.1), lo que la
 * entrega creó fuera de la colocación propuesta queda como aviso en el veredicto
 * (`architecture.placement_advisories`), sin reprobar.
 */
export async function withArchitectureVerdicts({ root, units, runs, judged, tree, runCommand, claimId, owner }) {
  const stored = await listArchitectureContracts(root);
  const contracts = stored.filter((contract) => contract.check);
  const provisional = await provisionalContracts(root, stored);
  if (!contracts.length && !provisional.length) return { judged, checks: [] };
  const members = await blockUnits(root, units, runs);
  const advisories = new Map(members.map((member) => [member.unit, misplacedPaths([...stored, ...provisional], createdPaths(member.weight),
    { initiativeId: member.initiative }).filter(({ contract }) => contract.provisional).map(placementAdvisory)]).filter(([, list]) => list.length));
  if (!contracts.length) return { judged: withNotes(judged, new Map(), advisories), checks: [] };
  // La misma regla que las validaciones (BL1, 1.3.0): la app que la unit toca y las que dependen de lo que tocó.
  const graph = await buildWorkspaceGraph(root);
  for (const member of members) member.affected = affectedBy(graph, member.paths);
  const statusOf = async (id) => (await getWorkItem(root, id).catch(() => null))?.item?.status ?? null;
  const added = new Map();
  const shrank = new Map();
  const checks = [];
  for (const contract of contracts) {
    const touching = members.filter((member) => member.affected.known && scopeAffected(graph, member.affected, contract.app).applies);
    if (!touching.length) continue;
    const adopting = touching.some((member) => protectedWriter(contract, { initiativeId: member.initiative }));
    if (!adopting && !(await checkEnforced(contract, statusOf))) continue;
    const [result] = await runAuditSuite({ root, unitId: touching[0].unit, runCommand, claimId, owner, tree,
      validations: [{ id: `architecture:${contract.app}`, category: "architecture", command: contract.check.command, cwd: contract.check.cwd }] });
    checks.push({ app: contract.app, exit_code: result.exit_code, units: touching.map((member) => member.unit) });
    for (const member of touching) {
      const failures = result.exit_code === 0 ? [] : [checkFailure(contract, result)];
      const file = contract.baseline ? member.weight.find((entry) => entry.path === contract.baseline && entry.status === "changed") : null;
      if (file && Number.isInteger(file.lines_before) && Number.isInteger(file.lines_after)) {
        if (file.lines_after > file.lines_before) failures.push(baselineGrowth(contract, file));
        else if (file.lines_after < file.lines_before) shrank.set(member.unit, { app: contract.app, baseline: contract.baseline, before: file.lines_before, after: file.lines_after });
      }
      if (failures.length) added.set(member.unit, [...(added.get(member.unit) ?? []), { result, failures }]);
    }
  }
  return { checks, judged: withNotes(judged.map((entry) => {
    let judgement = entry.judgement;
    for (const { result, failures } of added.get(entry.unit) ?? []) {
      judgement = withArchitectureFailures(runs.get(entry.unit).run, judgement, result.exit_code === 0 ? [] : [result], failures);
    }
    return { ...entry, judgement };
  }), shrank, advisories) };
}

/** Lo que el veredicto anota de la arquitectura sin reprobar: el registro que encogió y los avisos de colocación (AQ2). */
function withNotes(judged, shrank, advisories) {
  return judged.map((entry) => {
    const architecture = { ...(shrank.has(entry.unit) ? { baseline_shrank: shrank.get(entry.unit) } : {}),
      ...(advisories.has(entry.unit) ? { placement_advisories: advisories.get(entry.unit) } : {}) };
    return Object.keys(architecture).length ? { ...entry, judgement: { ...entry.judgement, architecture } } : entry;
  });
}
