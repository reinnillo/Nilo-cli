import test from "node:test";
import assert from "node:assert/strict";
import { projectIdentity } from "#autonomy/identity";
import { sessionHook } from "#agents/agents";
import { writeHubFile } from "#hub/hub";
import { initHub, joinHub } from "#hub/commands";
import { HUB_INDEX_BUDGET, hubIndex, showHub } from "#hub/hub-index";
import { twoMachines } from "./support/hub.mjs";

test("SessionStart lleva el índice del hub; con muchas máquinas cabe en su presupuesto y nombra lo que no cupo; hub:show trae la ficha entera (H4)", async (t) => {
  const data = await twoMachines(t, { projects: true });
  const noHub = await sessionHook({ project: data.projectA, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-sin-hub" }, env: data.a });
  assert.doesNotMatch(noHub.hookSpecificOutput.additionalContext, /Hub de Nilo/, "sin hub no hay índice");
  await initHub({ remote: data.remote, project: data.projectA, env: data.a });
  await joinHub({ remote: data.remote, project: data.projectB, env: data.b });
  const { project_id: projectB } = await projectIdentity(data.projectB);

  // B ve a A sin que nadie se lo explique: lo inyecta su SessionStart.
  const opened = await sessionHook({ project: data.projectB, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-b" }, env: data.b });
  const context = opened.hookSpecificOutput.additionalContext;
  assert.match(context, /--session-id S-b/);
  assert.match(context, new RegExp(`máquina ${data.idB} \\(esta\\)`), "esta máquina primero");
  assert.match(context, new RegExp(`máquina ${data.idA}: proyectos ITResolve`));
  assert.match(context, /proyecto itresolve-[0-9a-f]{6} «ITResolve» en .*: Mesa de ayuda de ITResolve/);

  // Muchas máquinas: el índice no pasa de su presupuesto y dice cuántas quedan fuera.
  for (let index = 0; index < 40; index += 1) {
    await writeHubFile(data.b, `projects/proyecto-${String(index).padStart(2, "0")}-abcdef/card.json`, { project_id: `proyecto-${index}-abcdef`, name: `Proyecto ${index}`,
      machine: data.idB, purpose: "Un servicio interno con un propósito bastante largo para ocupar su línea del índice entera" });
  }
  const index = await hubIndex({ env: data.b });
  assert.ok(index.length <= HUB_INDEX_BUDGET, `${index.length} caracteres`);
  const [, more] = /- y (\d+) más: nilo hub:show$/.exec(index);
  const shown = index.split("\n").filter((line) => line.startsWith("- ") && !line.startsWith("- y ")).length;
  assert.equal(shown + Number(more), (await showHub({ env: data.b })).index.length, "lo que no cabe se cuenta, no se calla");

  // El detalle bajo demanda.
  const card = await showHub({ env: data.b, projectId: projectB });
  assert.equal(card.project.name, "Tactical");
  assert.equal((await showHub({ env: data.b, machine: data.idA })).machine.machine_id, data.idA);
  await assert.rejects(showHub({ env: data.b, machine: "no-existe-000000" }), /HUB-NOT-FOUND/);
  await assert.rejects(showHub({ env: data.b, contract: "sin-barra" }), /HUB-SHOW-INVALID/);
});
