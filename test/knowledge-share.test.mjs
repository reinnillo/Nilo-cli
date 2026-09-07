import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { approveKnowledge, initializeKnowledge, shareKnowledge } from "../src/knowledge.mjs";

const DOCUMENTO = ["# Deploy", "", "Pasos del despliegue compartido."].join("\n");

async function standalone(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-share-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Share" }));
  await writeFile(join(root, "deploy.md"), DOCUMENTO);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("compartir en local propone y devuelve el comando de aprobacion", async (t) => {
  const data = await standalone("proyecto"); t.after(data.cleanup);
  const result = await shareKnowledge({ project: data.root, file: "deploy.md", title: "Procedimiento de deploy" });

  // Propone, no publica: sólo la aprobación del propietario crea autoridad.
  assert.equal(result.status, "PROPOSED");
  assert.equal(result.scope, "PROJECT");
  assert.match(result.approve_command, /knowledge:approve .* --apply$/);
  assert.match(result.note, /Sólo la aprobación del propietario/);
  assert.ok(result.path.endsWith("proposal.json"), result.path);

  // Y la aprobación es la que lo vuelve ACTIVE.
  const approved = await approveKnowledge({ project: data.root, proposal: result.path, apply: true });
  assert.equal(approved.entry.status, "ACTIVE");
  assert.equal(approved.entry.trust, "REVIEWED");
});

test("un proyecto standalone no puede publicar en el ecosistema", async (t) => {
  const data = await standalone("suelto"); t.after(data.cleanup);
  // Antes fallaba con "scope ECOSYSTEM requiere mode ecosystem", que no dice qué
  // hacer. Ahora nombra la salida.
  await assert.rejects(
    () => shareKnowledge({ project: data.root, file: "deploy.md", scope: "ECOSYSTEM", title: "Deploy" }),
    /KNOWLEDGE-SCOPE-UNAVAILABLE.*standalone.*--scope PROJECT/s,
  );
});

test("en un ecosistema, lo global aterriza en la autoridad y lo local en el proyecto", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-share-eco-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // `_governance` es una subcarpeta del ecosistema, igual que en producción. Se
  // inicializa antes de instalar: `createFileSafely` no sobrescribe, así que un
  // install previo dejaría el modo en standalone.
  await initializeKnowledge({ project: root, mode: "ecosystem", ecosystemId: "eco", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Eco", mode: "ecosystem" }));
  await writeFile(join(root, "deploy.md"), DOCUMENTO);

  const global = await shareKnowledge({ project: root, file: "deploy.md", scope: "ECOSYSTEM", title: "Deploy" });
  assert.equal(global.scope, "ECOSYSTEM");
  assert.equal(global.destination, join(root, "_governance"), "lo global apunta a la autoridad compartida");
  assert.equal(global.status, "PROPOSED");

  const local = await shareKnowledge({ project: root, file: "deploy.md", scope: "PROJECT", title: "Deploy local" });
  assert.equal(local.destination, root, "lo local se queda en el proyecto");
});
