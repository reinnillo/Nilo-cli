import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { unitFile } from "#work/unit-ref";
import { adoptWorkStore } from "#work/store-journal";
import { blockRecordPath } from "#work/block-record";
import { archiveSettledBlockRuns } from "#work/block-runs";
import { unitFileName } from "#work/unit-storage";
import { markArchived } from "#core/archive-marks";
import { proyectoGrande } from "./large-project.mjs";

/** Dimensiones del caso NX2: decenas de initiatives, claims, seguimientos e historia archivada.
 * El informe no da un censo exacto: se hacen explícitos tamaños reproducibles,
 * sin atribuirlos a una captura de la máquina del reporte.
 */
export const REPORTED_SIZE = Object.freeze({ initiatives: 40, units: 160, followUps: 80, history: 1200 });

export async function proyectoDelReporte(t) {
  const root = await proyectoGrande(t, { units: 4, history: REPORTED_SIZE.history });
  const paths = harnessPaths(root);
  const source = join(paths.queue, "fixture");
  const tree = await readFile(join(source, "initiative.json"), "utf8");
  const unitNames = await readdir(join(source, "units"));
  const delegations = join(paths.runtime, "agents", "delegations");
  const liveDelegations = [];
  for (const name of await readdir(delegations)) {
    if (!name.endsWith(".json")) continue;
    const text = await readFile(join(delegations, name), "utf8");
    if (JSON.parse(text).status === "DISPATCHED") liveDelegations.push(text);
    else await markArchived(delegations, name.slice(0, -5));
  }
  for (let index = 0; index < REPORTED_SIZE.initiatives; index += 1) {
    const initiative = index ? `frente-${index}` : "fixture";
    const identities = new Map();
    const sessions = new Set(liveDelegations.map((text) => JSON.parse(text).session_id));
    const copy = (text) => text.replaceAll("fixture", initiative).replaceAll("src/area-", `src/area-${initiative}-`)
      .replaceAll("dev-area-", `dev-${initiative}-area-`)
      .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, (id) => {
        if (sessions.has(id)) return id;
        if (!identities.has(id)) identities.set(id, randomUUID());
        return identities.get(id);
      });
    if (index) {
      const target = join(paths.queue, initiative);
      await mkdir(join(target, "units"), { recursive: true });
      await writeFile(join(target, "initiative.json"), JSON.stringify({ ...JSON.parse(copy(tree)), stream: JSON.parse(tree).stream }));
      for (const name of unitNames) {
        const originalUnit = await readFile(join(source, "units", name), "utf8");
        const originalId = JSON.parse(originalUnit).id;
        const id = originalId.replace("fixture/", `${initiative}/`);
        await writeFile(join(target, "units", unitFileName(id)), copy(originalUnit));
        for (const directory of [paths.claims, paths.codeRuns]) {
          const original = await readFile(unitFile(directory, originalId), "utf8").catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (original) await writeFile(unitFile(directory, id), copy(original));
        }
      }
      for (const text of liveDelegations) {
        const delegation = JSON.parse(copy(text));
        await writeFile(join(delegations, `${delegation.delegation_id}.json`), JSON.stringify(delegation));
      }
    }
    const recordPath = blockRecordPath(root, `${initiative}/B-000`);
    await mkdir(join(recordPath, ".."), { recursive: true });
    await writeFile(recordPath, JSON.stringify({ schema_version: "2.1.0", block: `${initiative}/B-000`, entries: [],
      follow_ups: [0, 1].map((number) => ({ id: `FU-${initiative}-${number}`, kind: "missing-validation",
        category: `pendiente-${number}`, units: [`${initiative}/U-000`] })) }));
  }
  await archiveSettledBlockRuns(root);
  await adoptWorkStore(root);
  return root;
}
