import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { p, t } from "#core/texts";
import { lastAudit, readBlockRecord, recordedBlocks } from "#work/block-record";
import { activePauses } from "#agents/external-providers";
import { relayPaths } from "#agents/relay-state";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { awaitsDecision } from "#knowledge/inspection-summary";
import { DEFAULT_ACCOUNT } from "#autonomy/machine";

/**
 * Lo urgente no espera al parte (A2, 21.6.0): mientras trabaja lo desatendido,
 * lo que necesita al propietario antes de que vuelva abre un issue en el repo
 * del proyecto. Lo demás va en el parte al volver (A1).
 *
 * Es urgente, leído del estado y no de un texto:
 * - el build roto: la última auditoría de un bloque quedó BLOCKED con una
 *   validación de la categoría `build` fallando;
 * - una cuenta sin sesión: una pausa `AUTH`, que no vence sola;
 * - una pregunta crítica: todo el trabajo ejecutable espera una respuesta del
 *   Human-Gate, y sin ella lo desatendido no puede seguir;
 * - un hallazgo crítico de la inspección (T1, 21.7.0) que espera su
 *   autorización: un secreto en el repositorio, por ejemplo.
 *
 * Uno por incidente, y como mucho uno al día por el mismo mientras siga sin
 * resolverse. Uno resuelto sale del registro: si vuelve, es otro incidente.
 */

const DAY_MS = 86_400_000;
const incidentsPath = (root) => join(relayPaths(root).directory, "incidents.json");

/** `gh` del sistema en el repo del proyecto; lo que se prueba lo sustituye. */
export function systemGh(args, { cwd }) {
  const result = spawnSync("gh", args, { cwd, encoding: "utf8", windowsHide: true });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr || result.error?.message || "" };
}

/** Los incidentes urgentes del proyecto ahora. `ownerWaiting` es lo que dijo `next` en este despertar. */
export async function projectIncidents(root, { ownerWaiting = null } = {}) {
  const incidents = [];
  for (const ref of await recordedBlocks(root)) {
    const audit = lastAudit(await readBlockRecord(root, ref));
    const broken = audit?.verdict === "BLOCKED" ? (audit.suite ?? []).filter((entry) => entry.category === "build" && entry.exit_code !== 0) : [];
    if (broken.length) {
      incidents.push({ key: `build-broken:${ref}`, title: t`Nilo: el build del bloque ${ref} está roto`,
        body: t(p`La última auditoría del bloque ${ref} (${audit.at}) quedó BLOCKED: ${broken.map((entry) => t`\`${entry.command}\` salió con ${entry.exit_code}`).join("; ")}.\n\n`,
          "Lo desatendido no lo arregla por su cuenta si el debugger no lo diagnostica. Mira `nilo report` y `nilo code:block:diagnose`.") });
    }
  }
  for (const pause of (await activePauses(root)).filter((entry) => entry.reason === "AUTH")) {
    incidents.push({ key: `account-auth:${pause.key}`, title: t`Nilo: la cuenta ${pause.key} no tiene sesión`,
      body: t(p`La sesión de ${pause.key} en esta máquina no está iniciada o caducó (${pause.run_id ?? pause.session_id}). Nada desatendido trabaja con ella hasta que el propietario `,
        p`la vuelva a iniciar${pause.account === DEFAULT_ACCOUNT ? "" : `: \`nilo account:connect ${pause.account}\``}.`) });
  }
  // Lo crítico que encontró la inspección y espera su decisión (T1, 21.7.0; AU2, 1.3.0): una fuga no espera al parte.
  for (const finding of (await listExplorationFindings(root)).filter((entry) => awaitsDecision(entry) && entry.severity === "critica")) {
    incidents.push({ key: `inspect-critical:${finding.id}`, title: t`Nilo: la inspección encontró algo crítico (${finding.id})`,
      body: t(p`${finding.title}. ${finding.proof}.\n\nEspera tu decisión: cuando entres, Nilo te lo plantea en tu conversación `,
        "(nilo inspect:decide). Hasta entonces nada lo toca.") });
  }
  if (ownerWaiting) {
    incidents.push({ key: `human-gate:${ownerWaiting.initiatives.join(",")}`, title: t("Nilo: el trabajo desatendido espera una respuesta tuya"),
      body: t(p`Todo el trabajo ejecutable espera ${ownerWaiting.pending} pregunta(s) del Human-Gate (${ownerWaiting.initiatives.join(", ")}). `,
        "Respóndelas con `nilo human-gate:list` cuando entres: hasta entonces lo desatendido no puede seguir.") });
  }
  return incidents;
}

/**
 * Abre un issue por incidente nuevo, y otro sólo si el mismo sigue sin
 * resolverse un día después. Devuelve lo que hizo con cada uno; un `gh` que
 * falla queda dicho, no se calla.
 */
export async function raiseIncidents(root, incidents, { gh = systemGh, now = new Date() } = {}) {
  const path = incidentsPath(root);
  const state = (await exists(path)) ? (await readJson(path)).incidents ?? {} : {};
  const current = new Set(incidents.map((incident) => incident.key));
  const next = Object.fromEntries(Object.entries(state).filter(([key]) => current.has(key)));
  const results = [];
  for (const incident of incidents) {
    const known = next[incident.key];
    if (known?.last_issue_at && now.getTime() - Date.parse(known.last_issue_at) < DAY_MS) {
      results.push({ key: incident.key, status: "already-open", issue: known.issue ?? null });
      next[incident.key] = { ...known, last_seen_at: now.toISOString() };
      continue;
    }
    const result = gh(["issue", "create", "--title", incident.title, "--body", incident.body], { cwd: root });
    if (result.code !== 0) {
      results.push({ key: incident.key, status: "failed", error: String(result.stderr || result.stdout).trim().slice(0, 300) });
      next[incident.key] = { ...(known ?? { first_seen_at: now.toISOString() }), last_seen_at: now.toISOString() };
      continue;
    }
    const issue = String(result.stdout).trim().split(/\r?\n/).at(-1) || null;
    results.push({ key: incident.key, status: "opened", issue });
    next[incident.key] = { first_seen_at: known?.first_seen_at ?? now.toISOString(), last_seen_at: now.toISOString(), last_issue_at: now.toISOString(), issue };
  }
  await mkdir(relayPaths(root).directory, { recursive: true });
  await writeJsonAtomic(path, { incidents: next });
  return results;
}
