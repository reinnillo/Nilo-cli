import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { createDelegation, declareSubagentCapability, sessionHook, startAgentSession } from "#agents/agents";
import { autonomyHook } from "#agents/relay";
import { MEMORY_RECALL, recallMemory, renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-recuerdo-${process.pid}`);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-recuerdo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Recuerdo" }));
  const directory = join(root, ".Nilo", "memory");
  await mkdir(directory, { recursive: true });
  // 300 entradas que no tratan de facturas ni de despliegues.
  for (let index = 0; index < 300; index += 1) {
    const name = `dato-${String(index).padStart(3, "0")}`;
    await writeFile(join(directory, `${name}.md`), renderMemoryEntry({ name, description: `El módulo m${index} guarda la tabla t${index}`,
      type: "project", sources: [], stale: null, body: `La tabla t${index} vive en el esquema e${index}.` }), "utf8");
  }
  await writeFile(join(directory, "despliegue-facturas.md"), renderMemoryEntry({ name: "despliegue-facturas",
    description: "Cómo se despliega la app facturas", type: "project", sources: [], stale: null,
    body: "La app facturas se despliega en Fly con `fly deploy` desde la rama main, nunca desde una rama de trabajo." }), "utf8");
  await syncMemoryIndex({ project: root });
  return root;
}

const prompt = (root, sessionId, text) => autonomyHook({ project: root, env: {},
  input: { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: text } });
const context = (output) => output?.hookSpecificOutput?.additionalContext ?? "";

test("MEM3: un mensaje llega con lo que la memoria sabe de él, una vez por sesión, en Claude y en Codex", async (t) => {
  const root = await fixture(t);
  for (const host of ["claude", "codex"]) {
    const sessionId = `recuerdo-${host}`;
    await sessionHook({ project: root, host, input: { hook_event_name: "SessionStart", session_id: sessionId, source: "startup" } });
    // Hasta 1.3.0 el contexto del mensaje no traía nada de la memoria.
    const first = context(await prompt(root, sessionId, "despliega facturas"));
    assert.match(first, /^Memoria relacionada con tu mensaje/m, host);
    assert.match(first, /^- despliegue-facturas — /m);
    assert.match(first, /> La app facturas se despliega en Fly/);
    assert.ok(Buffer.byteLength(first, "utf8") <= MEMORY_RECALL.bytes);
    assert.doesNotMatch(first, /dato-\d{3}/, "lo que no tiene relación no viene");
    assert.equal(context(await prompt(root, sessionId, "despliega facturas otra vez")), "", "lo ya entregado no se repite");
    assert.equal(context(await prompt(root, sessionId, "hola, ¿qué tal va todo?")), "", "un mensaje sin relación no recibe nada");
    // Compactar vacía lo entregado: el resumen no conserva el recuerdo.
    await sessionHook({ project: root, host, input: { hook_event_name: "SessionStart", session_id: sessionId, source: "compact" } });
    assert.match(context(await prompt(root, sessionId, "despliega facturas")), /despliegue-facturas/);
  }
  // Una entrada que cambia se vuelve a entregar.
  await writeMemory({ project: root, name: "despliegue-facturas", description: "Cómo se despliega la app facturas",
    body: "La app facturas se despliega en Fly desde main, con la etiqueta de la versión." });
  assert.match(context(await prompt(root, "recuerdo-claude", "despliega facturas")), /con la etiqueta de la versión/);
});

test("MEM3: sin índice o con la memoria ocupada, el mensaje sigue y se dice por qué no hay recuerdo", async (t) => {
  const root = await fixture(t);
  await rm(join(root, ".Nilo", "runtime", "memory", "search"), { recursive: true, force: true });
  const missing = await recallMemory(root, { text: "despliega facturas" });
  assert.equal(missing.status, "unavailable");
  assert.match(context(await prompt(root, "sin-indice", "despliega facturas")), /no se buscó \(falta el índice de búsqueda de la memoria: nilo memory:sync lo construye\)/);
  await syncMemoryIndex({ project: root });
  const lock = join(root, ".Nilo", "runtime", "locks", "memory.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "owner.json"), JSON.stringify({ owner: "otro", pid: 1, acquired_at: new Date().toISOString() }));
  const started = Date.now();
  assert.match(context(await prompt(root, "ocupada", "despliega facturas")), /la memoria estuvo ocupada más de 1 s/);
  assert.ok(Date.now() - started < 5_000);
});

test("MEM3: el encargo de un rol trae lo que cita lo que va a escribir y lo relacionado con su objetivo", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, "facturas"), { recursive: true });
  await writeFile(join(root, "facturas", "fly.toml"), "app = 'facturas'\n");
  await writeMemory({ project: root, name: "region-fly", description: "La región de producción es Bogotá", body: "primary_region = bog",
    paths: ["facturas/fly.toml"] });
  await addAuthorizedWorkItem({ project: root, id: "FACT-001", goal: "Cambiar el despliegue de facturas", risk: "medium",
    readSet: ["facturas/**"], writeSet: ["facturas/**"], acceptance: ["Despliega"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "recuerdo-rol" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada"] });
  // Hasta 1.3.0 el encargo llevaba sólo la vista: nada de lo que cita facturas/.
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "FACT-001", role: "developer",
    agentId: "recuerdo-developer", objective: "Despliega facturas con la nueva región." });
  assert.match(delegation.launch_prompt, /Memoria relacionada con tu encargo/);
  const recalled = delegation.launch_prompt.split("Memoria relacionada con tu encargo")[1];
  assert.ok(recalled.indexOf("\n- region-fly ") >= 0 && recalled.indexOf("\n- region-fly ") < recalled.indexOf("\n- despliegue-facturas "), "primero lo que cita lo que se escribe");
  assert.deepEqual(delegation.memory_delivery.recalled, ["region-fly", "despliegue-facturas"]);
});
