import { t } from "#core/texts";
import { listProbes } from "#knowledge/probes";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { newProjectIdentity, readProjectIdentity } from "#autonomy/identity";
import { readHubConfig } from "#hub/hub";

/**
 * Lo que `upgrade` hace al llevar un proyecto a 22.0.0 (U1).
 *
 * - El proyecto recibe su identidad estable (`.Nilo/identity.json`, R1) si no la
 *   tiene; la máquina recibe la suya al aplicar (`NILO_HOME/identity.json`).
 * - Las sondas que se tomaron por ssh (`--host`, retirado en X1) se conservan
 *   como evidencia, pero no se repiten desde aquí: se listan, con los hallazgos
 *   que las citan, y se dice cómo pasar a que esa máquina tenga su Nilo.
 * - Si la máquina no está en ningún hub, se propone unirse.
 *
 * No borra ni reescribe probes, hallazgos ni contratos.
 */
export async function release22Migration(root, { env = process.env } = {}) {
  const targets = [];
  if (!(await readProjectIdentity(root))) {
    targets.push({ relative_path: ".Nilo/identity.json", content: `${JSON.stringify(await newProjectIdentity(root), null, 2)}\n` });
  }
  const remote = (await listProbes(root)).filter((probe) => (probe.host ?? "local") !== "local");
  const ids = new Set(remote.map((probe) => probe.id));
  const findings = (await listExplorationFindings(root)).filter((finding) => (finding.evidence ?? []).some((entry) => ids.has(entry.probe)));
  const joined = Boolean(await readHubConfig(env));
  const report = {
    ...(remote.length ? { remote_probes: {
      probes: remote.map((probe) => ({ id: probe.id, type: probe.type, host: probe.host, finished_at: probe.finished_at ?? null })),
      findings: findings.map((finding) => finding.id),
      detail: t("se tomaron por ssh, que ya no se usa, y se conservan como evidencia; desde aquí ya no se repiten (explore:probe --host ya no existe). ",
        "Instala Nilo en cada una de esas máquinas, únela al hub (nilo hub:join --remote URL --project RUTA) y lo que necesites de ella pídelo con nilo initiative:share"),
    } } : {}),
    hub: joined ? { status: "joined" } : { status: "not-joined",
      next: t`únete al hub para que las demás máquinas conozcan este proyecto: nilo hub:join --remote URL --project ${root} (o nilo hub:init --remote URL para crearlo)` },
  };
  return { targets, report };
}
