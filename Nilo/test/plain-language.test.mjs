import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { technicalFragments } from "#core/plain-language";
import { addQuestions, readHumanGate } from "#work/human-gate";
import { convertUnit } from "#install/owner-model-migration";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Lo que se le pregunta al propietario va en palabras de todos los días (P2, 12.0.0).
 *
 * Desde 4.1.4 se pedía en los prompts y seguía pasando: ahora la pregunta se
 * valida al escribirse. Cada clase de fragmento técnico se rechaza; una pregunta
 * llana, aunque lleve siglas comunes, pasa.
 */

const FAMILY = Object.freeze({
  comando: ["¿Ejecuto nilo claim ahora?", "¿Lanzo git push al terminar?", "¿Uso request:send para pedirlo?"],
  flag: ["¿Lo instalo con --force?", "¿Lo abro con -n en otra ventana?"],
  ruta: ["¿Toco src/app/pagos.ts?", "¿Borro ./scripts antes?", "¿Limpio todo src/** de una vez?", "¿Uso /usr/local/bin para esto?"],
  fichero: ["¿Edito config.json a mano?", "¿Añado una clave al .env del proyecto?"],
  "id de unit": ["¿Cerramos UNIT-PAGOS ya?", "¿Retomamos pagos/U-002 mañana?"],
  "pregunta o petición": ["¿Respondo antes la Q-001?", "¿Aceptamos la REQ-004 de facturación?"],
  "código de error": ["¿Ignoramos el HUMAN-GATE-PLAIN-LANGUAGE de ayer?"],
  "identificador con guion bajo": ["¿Subimos el hand_off_pct a 40?"],
  "comillas de código": ["¿Ejecuto `npm test` antes de publicar?"],
});

const PLAIN = Object.freeze([
  "¿Montamos CI/CD para que cada cambio se publique solo?",
  "¿Conectamos la API de pagos del banco o seguimos con transferencias?",
  "¿Aceptamos acentos en los nombres de cliente/proveedor (UTF-8)?",
  "¿Publicamos la página de precios en https://ejemplo.com/precios/2027?",
  "¿Instalo Docker ahora, aunque pida permisos del sistema (ventana UAC)?",
  "¿A qué hora, 10:30 o 11:00, mandamos el aviso a los clientes?",
]);

test("cada clase de fragmento técnico se reconoce con su nombre; una pregunta llana con siglas comunes no tiene ninguno", () => {
  for (const [kind, texts] of Object.entries(FAMILY)) {
    for (const text of texts) {
      const fragments = technicalFragments(text);
      assert.ok(fragments.some((entry) => entry.kind === kind), `${text}: ${JSON.stringify(fragments)}`);
    }
  }
  for (const text of PLAIN) assert.deepEqual(technicalFragments(text), [], text);
});

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-llano-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Llano" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-LLANO", goal: "Unit para probar el lenguaje llano", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  return root;
}

const decision = (question, options = [{ label: "Sí", description: "Seguimos así" }, { label: "No", description: "Lo dejamos" }]) =>
  ({ kind: "decision", header: "Decidir", question, options });

test("human-gate:add rechaza una pregunta técnica en su texto, cabecera u opciones, nombrando los fragmentos, y acepta la llana", async (t) => {
  const root = await fixture(t);
  for (const [kind, texts] of Object.entries(FAMILY)) {
    for (const text of texts) {
      await assert.rejects(addQuestions(root, "fixture", [decision(text)], { source: "planner" }),
        (error) => /^HUMAN-GATE-PLAIN-LANGUAGE: la pregunta 1 lleva términos técnicos/.test(error.message) && error.message.includes(`(${kind})`), text);
    }
  }
  await assert.rejects(addQuestions(root, "fixture", [decision("¿Seguimos con el plan?", [{ label: "Sí", description: "Corre nilo claim" },
    { label: "No", description: "Lo dejamos" }])], { source: "planner" }), /HUMAN-GATE-PLAIN-LANGUAGE: .*«nilo claim» \(comando\)/);
  await assert.rejects(addQuestions(root, "fixture", [{ ...decision("¿Seguimos con el plan?"), header: "UNIT-LLANO" }], { source: "planner" }),
    /HUMAN-GATE-PLAIN-LANGUAGE/);
  await addQuestions(root, "fixture", PLAIN.map((text) => decision(text)), { source: "planner" });
  assert.equal((await readHumanGate(root, "fixture")).questions.length, PLAIN.length);
});

test("las preguntas que escribe Nilo (seguridad, Docker y migración) pasan el validador", async () => {
  const { readFile } = await import("node:fs/promises");
  const security = await readFile(new URL("../src/governance/security.mjs", import.meta.url), "utf8");
  const template = security.match(/question: `(¿Autorizas[^`]+)`/)[1].replace("${environment}", "staging");
  assert.deepEqual(technicalFragments(template), [], template);

  const provision = await readFile(new URL("../src/install/provision.mjs", import.meta.url), "utf8");
  const docker = [...provision.matchAll(/"((?:Docker|Nilo) necesita[^"]+)"/g)].map((match) => match[1]);
  assert.equal(docker.length, 2);
  for (const text of docker) assert.deepEqual(technicalFragments(text), [], text);
  for (const cause of [...provision.matchAll(/cause: "([^"]+)"/g)].map((match) => match[1])) {
    assert.deepEqual(technicalFragments(cause), [], `la causa va en la descripción de la opción: ${cause}`);
  }

  const { questions } = convertUnit({ id: "UNIT-VIEJA", status: "OPEN", human_gate: "ok", awaiting_owner: { question: "seguir" } });
  for (const { input } of questions) {
    assert.deepEqual([input.question, ...input.options?.flatMap((option) => [option.label, option.description]) ?? []]
      .flatMap(technicalFragments), [], input.question);
  }
});
