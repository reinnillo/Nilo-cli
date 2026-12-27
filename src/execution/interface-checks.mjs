import { existsSync } from "node:fs";
import { join } from "node:path";
import { t } from "#core/texts";
import { runAuditSuite, withInterfaceCheck } from "#execution/code-run";
import { deliveredPaths } from "#quality/candidate-plan";
import { contractValidationId, saveContractValidation } from "#quality/quality-validations";
import { parseBlockRef } from "#work/blocks";
import { readUnitCodeRun } from "#work/candidate";
import { checkedInterfaces, fieldLines, interfaceSides } from "#work/interface-shape";
import { readInitiativeTree } from "#work/unit-placement";
import { satisfiesDependency } from "#work/unit-states";
import { getWorkItem } from "#work/work-items";
import { outputPlace } from "#work/command-outputs";

/**
 * La prueba que junta los dos lados reales de una interfaz (CT2, 1.8.0).
 *
 * La aceptación es de una unit y corre contra lo que esa unit cree del otro lado:
 * un consumidor que envía un campo de más y un proveedor que lo rechaza pasaban
 * los dos. El `check` de la interfaz corre en el árbol del juicio en cuanto están
 * todos sus lados, juzgándose ahora o ya cerrados, sea cual sea el riesgo.
 *
 * Si falla, reprueba la entrega de quien la usa: se construye sobre la de quien la
 * ofrece y es la última en llegar. Sólo si la que llega es la otra, reprueba ésa.
 */

const GLOB = /[*?[\]{}]/;
/** El trozo fijo de un patrón: el directorio o el fichero que nombra sin comodines. */
const fixedPart = (pattern) => {
  const parts = pattern.split("/");
  const wild = parts.findIndex((part) => GLOB.test(part));
  return (wild === -1 ? parts : parts.slice(0, wild)).join("/");
};

/** ¿Está en este árbol algo de lo que hizo la unit? Un lado cerrado en otra máquina puede vivir en un repo que aquí no está. */
async function present(root, tree, unit) {
  const { item } = await getWorkItem(root, unit);
  const run = await readUnitCodeRun(root, unit).catch(() => null);
  const paths = [...(run ? deliveredPaths(run) : []), ...(item.write_set ?? []).map(fixedPart)];
  return !paths.length || paths.some((path) => existsSync(join(tree, path)));
}

const closedSide = async (root, unit) => {
  const status = (await getWorkItem(root, unit).catch(() => null))?.item.status;
  return satisfiesDependency(status) || status === "AWAITING_SECURITY_RETEST";
};

/** Las interfaces con prueba de la initiative del bloque a las que no les falta ningún lado con `units`, y en las que alguna participa. */
async function joinedBy(root, block, units) {
  const { initiative_id: initiative } = parseBlockRef(block);
  const joined = [];
  for (const entry of checkedInterfaces((await readInitiativeTree(root, initiative))?.tree)) {
    const others = interfaceSides(entry).filter((unit) => !units.includes(unit));
    if (others.length === interfaceSides(entry).length) continue;
    if ((await Promise.all(others.map((unit) => closedSide(root, unit)))).every(Boolean)) joined.push({ initiative, entry, others });
  }
  return joined;
}

const tail = (result) => String(result.stderr || result.stdout || "").trim().split("\n").slice(-8).join("\n").slice(0, 1200);

function checkFailure(entry, result) {
  const sides = t`${entry.consumes.join(", ")} con ${entry.provides}`;
  return { check: t`prueba de la interfaz ${entry.id}: ${sides}`, cause: "interface-check",
    expected: t`${entry.check} termina con exit 0: lo que envía un lado es lo que acepta el otro`,
    observed: `exit ${result.exit_code}: ${tail(result) || t("sin salida")}`,
    evidence: t("la prueba corrió con el código real de los dos lados, en el árbol del bloque") + outputPlace(result),
    constraint: `request: ${fieldLines(entry.request).join("; ") || t("sin campos")} · response: ${fieldLines(entry.response).join("; ") || t("sin campos")}`,
    recommendation: t`ajusta tu lado a esos campos; si ya los cumple y quien falla es ${entry.provides}, dilo en tu entrega con la salida que lo demuestra y pide un diagnóstico` };
}

function missingSide(entry, absent) {
  return { check: t`prueba de la interfaz ${entry.id}`, cause: "interface-side-missing", expected: t`los dos lados de ${entry.id} están en esta máquina`,
    observed: t`no está aquí lo que hizo ${absent.join(", ")}: ${entry.check} no se puede correr`,
    recommendation: t`trae a esta máquina el repositorio de ${absent.join(", ")} y vuelve a juzgar; sin él no se sabe si los dos lados se entienden` };
}

/**
 * Los veredictos con la prueba de cada interfaz que se completa con ellos.
 * `judged` es `[{ unit, judgement }]`; una entrega que ya reprueba no la gasta.
 */
export async function withInterfaceVerdicts({ root, block, units, runs, judged, tree, runCommand, claimId, owner }) {
  const passing = judged.filter((entry) => entry.judgement.result === "PASS").map((entry) => entry.unit);
  const checks = [];
  const verdicts = new Map(judged.map((entry) => [entry.unit, entry.judgement]));
  for (const { initiative, entry, others } of await joinedBy(root, block, passing)) {
    const consumers = entry.consumes.filter((unit) => units.includes(unit));
    const answers = consumers.length ? consumers : [entry.provides];
    const absent = [];
    for (const unit of others) if (!(await present(root, tree ?? root, unit))) absent.push(unit);
    const [result] = absent.length ? [null] : await runAuditSuite({ root, unitId: answers[0], runCommand, claimId, owner, tree,
      validations: [{ id: contractValidationId(initiative, entry.id), category: "contrato", command: entry.check, cwd: ".", units: interfaceSides(entry) }] });
    checks.push({ initiative, interface: entry.id, command: entry.check, units: interfaceSides(entry), exit_code: result?.exit_code ?? null,
      ...(absent.length ? { not_run: t`no está en esta máquina lo que hizo ${absent.join(", ")}` } : {}) });
    if (result?.exit_code === 0) continue;
    for (const unit of answers) {
      verdicts.set(unit, withInterfaceCheck(runs.get(unit).run, verdicts.get(unit), result ? [result] : [],
        result ? checkFailure(entry, result) : missingSide(entry, absent), { unjudgeable: !result }));
    }
  }
  return { checks, judged: judged.map((entry) => ({ ...entry, judgement: verdicts.get(entry.unit) })) };
}

/** Deja en el proyecto la prueba de cada interfaz a la que `closing` le cierra el último lado: desde ahí corre en toda auditoría de bloque y en `inspect`. */
export async function keepClosedContracts(root, block, closing) {
  const kept = [];
  for (const { initiative, entry } of closing.length ? await joinedBy(root, block, closing) : []) {
    kept.push((await saveContractValidation(root, { initiative, id: entry.id, command: entry.check })).id);
  }
  return kept;
}
