import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { LAUNCH_MEMORY, setModelProfile } from "#agents/model-profile";
import { MEMORY_DIRECTORY, renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { sessionHook } from "#agents/agents";
import { renderRolesDocument } from "#agents/roles-document";
import { recallForPrompt } from "#agents/memory-delivery";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * LP1: el encargo compacto. Hasta 1.5.0 el launch_prompt llevaba por defecto la
 * vista entera de la memoria (1.1.0), hasta 25 000 bytes aunque el encargo
 * tocara un fichero. Compacto, lleva lo que cita su write-set y el recuerdo del
 * encargo, y nombra lo que deja fuera. Desde RD5 (1.6.0) es el valor por
 * defecto; la vista entera, que desde ME3 (1.8.2) es la que recibe la sesión,
 * sigue con `launch_memory: full`.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-encargo-${process.pid}`);

/** La cota del encargo compacto: 3018 medidos en 1.5.0, con 162 nombres omitidos. */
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
  // Y lo esencial: lo que abre toda sesión.
  for (let index = 0; index < 30; index += 1) {
    await writeFile(join(root, MEMORY_DIRECTORY, `regla-${index}.md`), renderMemoryEntry({ name: `regla-${index}`, type: "feedback", sources: [], updated: "2026-12-01",
      description: `Regla número ${index} que vale para todo el proyecto y que ninguna sesión debe tener que preguntar, con el detalle justo para cumplirla`, body: "x" }), "utf8");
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

test("LP1/RD5: por defecto el encargo lleva lo que cita su write-set y lo omitido nombrado; con launch_memory full, la vista entera", async (t) => {
  const root = await proyecto(t);
  const compacta = await delegar(root, "S-COMPACTA", UNITS[1]);
  await setModelProfile({ project: root, launchMemory: "full" });
  const entera = await delegar(root, "S-ENTERA", UNITS[0]);
  assert.ok(bytes(entera.launch_prompt) > bytes(compacta.launch_prompt) + 4_000, `la vista entera: ${bytes(entera.launch_prompt)} bytes`);
  assert.match(entera.launch_prompt, /^- regla-29 — /m);
  assert.equal(entera.memory_delivery.mode, undefined, "full declarado, como hasta 1.5.0");
  assert.equal(entera.memory_delivery.omitted, undefined);

  t.diagnostic(`encargo: ${bytes(entera.launch_prompt)} bytes entero, ${bytes(compacta.launch_prompt)} compacto`);
  assert.ok(bytes(compacta.launch_prompt) < COMPACT_MAX, `el encargo compacto mide ${bytes(compacta.launch_prompt)} bytes`);
  assert.equal(compacta.memory_delivery.mode, "compact");
  assert.match(compacta.launch_prompt, /^- guia-estilo — la guía de docs/m, "la línea que cita lo que va a escribir");
  assert.match(compacta.launch_prompt, /Omitidas de la vista: .*regla-0/);
  assert.match(compacta.launch_prompt, /nilo memory:show NOMBRE/);
  assert.ok(compacta.memory_delivery.omitted.includes("regla-0"));
  assert.ok(!compacta.memory_delivery.omitted.includes("relleno-000"), "lo que tampoco lleva la vista no se nombra: crece con la memoria");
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
  const configured = await setModelProfile({ project: root, launchMemory: "full" });
  assert.equal(configured.launch_memory, "full");
  const porPerfil = await delegar(root, "S-PERFIL", UNITS[0]);
  assert.equal(porPerfil.memory_delivery.mode, undefined);
  assert.match(porPerfil.launch_prompt, /^- regla-0 — /m);
  const compacta = await delegar(root, "S-PIDE-COMPACTA", UNITS[1], { compactMemory: true });
  assert.equal(compacta.memory_delivery.mode, "compact");
  assert.ok(bytes(compacta.launch_prompt) < COMPACT_MAX);
});

test("RD5 y ME3: la sesión abre con el núcleo entero; lo demás llega al preguntar por ello", async (t) => {
  const root = await proyecto(t);
  // Codex no tiene memoria propia apuntada a la del proyecto: el índice le llega por el hook (ME1, 1.8.2).
  await writeMemory({ project: root, name: "preferencia-tono", type: "feedback", description: "el propietario quiere respuestas breves y en español", body: "Breve." });
  const abrir = async (session, source) => (await sessionHook({ project: root, host: "codex",
    input: { hook_event_name: "SessionStart", session_id: session, ...(source ? { source } : {}) } })).hookSpecificOutput.additionalContext;
  const apertura = await abrir("S-APERTURA");
  t.diagnostic(`apertura: ${bytes(apertura)} bytes`);
  assert.match(apertura, /^- preferencia-tono — el propietario quiere respuestas breves/m, "el núcleo va entero");
  assert.doesNotMatch(apertura, /relleno-000/, "lo demás no va ni por su nombre");
  assert.match(apertura, /nilo memory:show NOMBRE/);
  assert.ok(apertura.length < 8_500, `la apertura mide ${apertura.length} caracteres`);
  const recuerdo = await recallForPrompt(root, "S-APERTURA", "¿qué dice la guía de estilo de docs?");
  assert.match(recuerdo, /^- guia-estilo — la guía de docs usa títulos en frase/m);
  assert.doesNotMatch(recuerdo, /guia-estilo[^\n]*ya en la vista/);
  const nucleo = await recallForPrompt(root, "S-APERTURA", "¿cómo quiere el propietario las respuestas breves?");
  assert.doesNotMatch(nucleo, /— el propietario quiere respuestas breves/, "lo del núcleo ya llegó entero: no se repite su línea");
  // Reanudar sin cambios no repite nada; una entrada nueva llega como actualización.
  assert.doesNotMatch(await abrir("S-APERTURA", "resume"), /Memoria del proyecto|Actualización del índice/);
  await writeMemory({ project: root, name: "nueva-entrada", type: "feedback", description: "una regla nueva", body: "Nueva." });
  assert.match(await abrir("S-APERTURA", "resume"), /Actualización del índice de memoria[^]*nueva-entrada/);
});

test("RD5: ROLES.md dice qué memoria lleva el encargo, con el mismo valor por defecto que el lanzamiento", async () => {
  assert.match(await renderRolesDocument(), /Memoria del encargo: `compact`/);
  assert.match(await renderRolesDocument({ launch_memory: "full" }), /Memoria del encargo: `full`/);
  assert.doesNotMatch(await renderRolesDocument(), /{{/, "sin marcadores sin rellenar");
});

test("LP1: el esquema de la config admite launch_memory con los mismos valores que profile:set", async () => {
  // agent_runtime no admite claves de más: sin esto, lo que escribe profile:set --launch-memory sale como error en el editor.
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/config.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.properties.agent_runtime.properties.launch_memory.enum, [...LAUNCH_MEMORY]);
});
