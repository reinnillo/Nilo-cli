import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { UPPER_ID } from "#core/json";
import { exists } from "#core/paths";
import { readMachineIdentity } from "#autonomy/identity";
import { either, p, t } from "#core/texts";
import { hubPaths, readHubConfig, readHubFile } from "#hub/hub";

/**
 * El contexto del hub (H4, 22.0.0): lo que una sesión sabe de las demás
 * máquinas sin que el propietario lo explique.
 *
 * SessionStart inyecta un índice compacto: una línea por máquina, por proyecto
 * y por contrato, de lo último que bajó esta máquina (no baja nada: abrir sesión
 * no espera a la red). Tiene un presupuesto fijo de caracteres; lo que no cabe
 * se nombra como «N más» con el comando que lo trae. El detalle, una ficha o un
 * contrato enteros, lo da `hub:show` cuando hace falta.
 */

export const HUB_INDEX_BUDGET = 1_200;
const PURPOSE_IN_INDEX = 80;

async function listDirectory(path) {
  return (await exists(path)) ? (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
}

/** Lo que hay en el clon: fichas de máquinas y proyectos, y contratos, sin interpretar. */
async function hubContents(env) {
  const { clone } = hubPaths(env);
  const machines = [], projects = [], contracts = [], unreadable = [];
  // La ficha de otra máquina que no se puede leer no deja a esta sin índice: se nombra, no se calla.
  const card = (path) => readHubFile(env, path).catch(() => { unreadable.push(path); return null; });
  for (const id of await listDirectory(join(clone, "nodes"))) {
    const value = await card(`nodes/${id}/card.json`);
    if (value) machines.push(value);
  }
  for (const id of await listDirectory(join(clone, "projects"))) {
    const value = await card(`projects/${id}/card.json`);
    if (value) projects.push(value);
    for (const contract of value?.exposes ?? []) contracts.push({ project_id: id, ...contract });
  }
  return { machines, projects, contracts, unreadable };
}

const short = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Las líneas del índice, en orden: esta máquina primero, después las demás, los proyectos y los contratos. */
async function indexLines(env) {
  const own = (await readMachineIdentity(env))?.machine_id ?? null;
  const { machines, projects, contracts, unreadable } = await hubContents(env);
  const names = new Map(projects.map((card) => [card.project_id, card.name]));
  machines.sort((left, right) => (right.machine_id === own) - (left.machine_id === own) || left.machine_id.localeCompare(right.machine_id));
  return [
    ...machines.map((card) => t(p`- máquina ${card.machine_id}${either(card.machine_id === own, " (esta)", "")}${card.type ? `, ${card.type}` : ""}: `,
      p`${card.projects?.length ? t`proyectos ${card.projects.map((project) => project.name ?? names.get(project.project_id) ?? project.project_id).join(", ")}` : t("sin proyectos")}`,
      p`${card.last_wake_at ? t`; último despertar publicado ${card.last_wake_at}` : ""}`)),
    ...projects.map((card) => t(p`- proyecto ${card.project_id} «${card.name}» en ${card.machine}${card.purpose ? `: ${short(card.purpose, PURPOSE_IN_INDEX)}` : ""}`,
      p`${card.initiatives?.length ? `; ${card.initiatives.length} initiative(s)` : ""}`)),
    ...contracts.map((contract) => t`- contrato ${contract.project_id}/${contract.id} (revisión ${String(contract.revision ?? "").slice(0, 7)})`),
    ...(unreadable.length ? [t`- ficha(s) ilegible(s) en el hub: ${unreadable.join(", ")}`] : []),
  ];
}

/**
 * El índice dentro de su presupuesto, o null sin hub. Lo que no cabe se nombra:
 * nunca se corta una línea a medias ni se calla que hay más.
 */
export async function hubIndex({ env = process.env, budget = HUB_INDEX_BUDGET } = {}) {
  if (!(await readHubConfig(env))) return null;
  const lines = await indexLines(env);
  if (!lines.length) return null;
  const header = t("Hub de Nilo (lo último que bajó esta máquina; el detalle con nilo hub:show):");
  const kept = [header];
  let used = header.length;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const rest = lines.length - index - 1;
    const tail = rest ? t`\n- y ${rest} más: nilo hub:show`.length : 0;
    if (used + 1 + lines[index].length + tail > budget) break;
    kept.push(lines[index]);
    used += 1 + lines[index].length;
  }
  if (index < lines.length) kept.push(t`- y ${lines.length - index} más: nilo hub:show`);
  return kept.join("\n");
}

/**
 * `nilo hub:show [--machine ID | --project-id ID | --contract PROYECTO/ID]`:
 * una ficha o un contrato enteros; sin nada, el índice entero, sin presupuesto.
 */
export async function showHub({ env = process.env, machine, projectId, contract } = {}) {
  if (!(await readHubConfig(env))) throw new Error(t("HUB-NOT-JOINED: esta máquina no está en ningún hub: nilo hub:join --remote URL"));
  const read = async (path, what) => {
    const value = await readHubFile(env, path).catch(() => null);
    if (!value) throw new Error(t`HUB-NOT-FOUND: el hub no tiene ${what} (nilo hub:show da el índice; nilo hub:sync baja lo último)`);
    return value;
  };
  const segment = /^[a-z0-9][a-z0-9._-]{0,120}$/;
  if (machine !== undefined) {
    if (!segment.test(machine)) throw new Error(t`HUB-SHOW-INVALID: --machine es el id de una máquina del hub, no ${JSON.stringify(machine)}`);
    return { machine: await read(`nodes/${machine}/card.json`, t`la máquina ${machine}`) };
  }
  if (projectId !== undefined) {
    if (!segment.test(projectId)) throw new Error(t`HUB-SHOW-INVALID: --project-id es el id de un proyecto del hub, no ${JSON.stringify(projectId)}`);
    return { project: await read(`projects/${projectId}/card.json`, t`el proyecto ${projectId}`) };
  }
  if (contract !== undefined) {
    const [owner, id, ...rest] = String(contract).split("/");
    if (!segment.test(owner ?? "") || !UPPER_ID.test(id ?? "") || rest.length) {
      throw new Error(t`HUB-SHOW-INVALID: --contract es PROYECTO/ID (itresolve-3fa2c1/INVENTARIO), no ${JSON.stringify(contract)}`);
    }
    return { contract: await read(`projects/${owner}/contracts/${id}.json`, t`el contrato ${contract}`) };
  }
  return { index: await indexLines(env) };
}
