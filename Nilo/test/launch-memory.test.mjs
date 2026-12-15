import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { LAUNCH_MEMORY, setModelProfile } from "#agents/model-profile";
import { MEMORY_DIRECTORY, renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * LP1: el encargo compacto. Por defecto el launch_prompt lleva la vista entera
 * de la memoria (1.1.0), hasta 25 000 bytes aunque el encargo toque un fichero.
 * Con --compact-memory, o launch_memory del perfil, lleva lo que cita su
 * write-set y el recuerdo del encargo, y nombra lo que deja fuera.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-encargo-${process.pid}`);

/** La cota del encargo compacto con una vista llena (25 617 bytes entera): 3018 medidos en 1.5.0, con 162 nombres omitidos. */
const COMPACT_MAX = 4_000;
const UNITS = ["W-0001", "W-0002"];

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-encargo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(join(created, "docs"), { recursive: true });
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Encargo" }));
  const root = await resolveProject(created);
  await writeFile(join(root, "docs", "guia.md"), "# Guía\n", "utf8");
  await writeFile(join(root, "src", "otro.mjs"), "export const otro = 1;\n", "utf8");
  for (const id of UNITS) {
    await addAuthorizedWorkItem({ project: root, id, goal: `Objetivo verificable: redactar la guía (${id})`, kind: "general", assignedRole: "explorer",
      risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda la guía"], tests: ['node -e "process.exit(0)"'] });
  }
  // Una vista llena: entradas que no citan nada de la unit, escritas como las deja memory:add.
  for (let index = 0; index < 160; index += 1) {
    const name = `relleno-${String(index).padStart(3, "0")}`;
    await writeFile(join(root, MEMORY_DIRECTORY, `${name}.md`), renderMemoryEntry({ name, type: "project", sources: [], updated: "2026-12-01",
      description: `Hecho número ${index} del proyecto sobre facturación, almacenes y nóminas que no toca la documentación; se conserva para la sesión que lo necesite` ,
      body: `Detalle del hecho ${index}.` }), "utf8");
  }
  await syncMemoryIndex({ project: root });
  await writeMemory({ project: root, name: "guia-estilo", description: "la guía de docs usa títulos en frase, sin mayúsculas iniciales", body: "docs/guia.md sigue el estilo.", paths: ["docs/guia.md"] });
  await writeMemory({ project: root, name: "otro-modulo", description: "src/otro.mjs exporta una constante que nadie importa", body: "src/otro.mjs exporta otro.", paths: ["src/otro.mjs"] });
  return root;
}

/** Una delegación por unit: la anterior sigue abierta. */
const delegar = async (root, session, unit, options = {}) => {
  await startAgentSession({ project: root, provider: "claude", sessionId: session });
  return createDelegation({ project: root, sessionId: session, id: unit, role: "explorer", agentId: `exp-${session}`,
    objective: "Redactar la guía de la documentación", ...options });
};
const bytes = (text) => Buffer.byteLength(text, "utf8");

test("LP1: sin la opción el encargo lleva la vista entera; con --compact-memory, lo que cita su write-set y lo omitido nombrado", async (t) => {
  const root = await proyecto(t);
  const entera = await delegar(root, "S-ENTERA", UNITS[0]);
  assert.ok(bytes(entera.launch_prompt) > 20_000, `la vista entera: ${bytes(entera.launch_prompt)} bytes`);
  assert.match(entera.launch_prompt, /relleno-000/);
  assert.equal(entera.memory_delivery.mode, undefined, "sin la opción, como hasta 1.4.x");
  assert.equal(entera.memory_delivery.omitted, undefined);

  const compacta = await delegar(root, "S-COMPACTA", UNITS[1], { compactMemory: true });
  t.diagnostic(`encargo: ${bytes(entera.launch_prompt)} bytes entero, ${bytes(compacta.launch_prompt)} compacto`);
  assert.ok(bytes(compacta.launch_prompt) < COMPACT_MAX, `el encargo compacto mide ${bytes(compacta.launch_prompt)} bytes`);
  assert.equal(compacta.memory_delivery.mode, "compact");
  assert.match(compacta.launch_prompt, /\[guia-estilo\]\(guia-estilo\.md\) — la guía de docs/, "la línea que cita lo que va a escribir");
  assert.match(compacta.launch_prompt, /Omitidas de la vista: .*otro-modulo/);
  assert.match(compacta.launch_prompt, /nilo memory:show NOMBRE/);
  assert.ok(compacta.memory_delivery.omitted.includes("otro-modulo"));
  assert.ok(compacta.memory_delivery.omitted.includes("relleno-000"));
  assert.ok(!compacta.memory_delivery.omitted.includes("guia-estilo"), "lo entregado no se nombra como omitido");
  for (const name of compacta.memory_delivery.recalled ?? []) assert.ok(!compacta.memory_delivery.omitted.includes(name), `${name} llega en el recuerdo`);
  assert.notEqual(compacta.memory_delivery.index_hash, entera.memory_delivery.index_hash, "la huella es la de lo que se entregó");
  // memory_delivery no admite claves de más: cada una que registra la delegación está en su esquema.
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8")).properties.memory_delivery;
  for (const key of new Set([...Object.keys(entera.memory_delivery), ...Object.keys(compacta.memory_delivery)])) assert.ok(schema.properties[key], `${key} está en el esquema`);
});

test("LP1: launch_memory del perfil decide por defecto, la opción de la delegación gana y un valor desconocido se rechaza", async (t) => {
  const root = await proyecto(t);
  await assert.rejects(setModelProfile({ project: root, launchMemory: "mini" }), /PROFILE-INVALID: launch_memory es uno de full, compact/);
  const configured = await setModelProfile({ project: root, launchMemory: "compact" });
  assert.equal(configured.launch_memory, "compact");
  const porPerfil = await delegar(root, "S-PERFIL", UNITS[0]);
  assert.equal(porPerfil.memory_delivery.mode, "compact");
  assert.ok(bytes(porPerfil.launch_prompt) < COMPACT_MAX);
  const entera = await delegar(root, "S-PIDE-ENTERA", UNITS[1], { compactMemory: false });
  assert.equal(entera.memory_delivery.mode, undefined);
  assert.match(entera.launch_prompt, /relleno-000/);
});

test("LP1: el esquema de la config admite launch_memory con los mismos valores que profile:set", async () => {
  // agent_runtime no admite claves de más: sin esto, lo que escribe profile:set --launch-memory sale como error en el editor.
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/config.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.properties.agent_runtime.properties.launch_memory.enum, [...LAUNCH_MEMORY]);
});
