import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { canonicalJson, sha256 } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { setOwnerProfile } from "#governance/owner-profile";
import { unitLocations } from "#work/unit-storage";
import { readHumanGate, unitHolds } from "#work/human-gate";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * M1 (8.0.0): un proyecto 7.1.2 con gates en texto, una espera abierta,
 * decisiones del propietario y registros firmados pasa al modelo nuevo sin
 * perder decisiones, y una segunda ejecución no cambia nada.
 */

const DECIDIDO = "Sí: el corte de las 18:00 se mantiene";

async function proyecto712(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-m1-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Migracion M1" }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await setOwnerProfile({ project: root, scope: "user", field: "id", value: "alex", apply: true });
  const unidad = (id, goal) => addAuthorizedWorkItem({ project: root, id, goal, risk: "medium",
    readSet: ["docs/**"], writeSet: [`docs/${id.toLowerCase()}/**`], acceptance: ["El documento queda escrito"], tests: ["node --version"] });
  await unidad("UNIT-GATE", "Desplegar el corte nocturno a producción");
  await unidad("UNIT-DECIDIDA", "Mover el corte a las 18:00 en producción");
  await unidad("UNIT-ESPERA", "Elegir el proveedor de correo para avisos");
  await unidad("UNIT-ESCALADA", "Renombrar la tabla de facturas históricas");
  const locations = await unitLocations(root);
  const legado = async (id, fields) => {
    const { path, item } = locations.get(id);
    await writeFile(path, `${JSON.stringify({ ...item, ...fields }, null, 2)}\n`, "utf8");
  };
  await legado("UNIT-GATE", { human_gate: "Aprobar el despliegue a producción", owner_decisions: [] });
  await legado("UNIT-DECIDIDA", { human_gate: "Aprobar el corte a las 18:00",
    owner_decisions: [{ question: "Aprobar el corte a las 18:00", asked_by: "developer", asked_at: "2026-09-01T10:00:00.000Z",
      decision: DECIDIDO, decided_at: "2026-09-01T11:00:00.000Z", human_gate: "Aprobar el corte a las 18:00" }] });
  await legado("UNIT-ESPERA", { human_gate: null,
    awaiting_owner: { question: "¿Usamos el proveedor de correo actual o migramos a otro?", asked_by: "developer", asked_at: "2026-09-02T09:00:00.000Z" } });
  await legado("UNIT-ESCALADA", { human_gate: null, owner_decisions: [{ question: "La tabla histórica se renombra o se copia",
    asked_by: "architect", asked_at: "2026-09-03T09:00:00.000Z", decision: "Se renombra y se deja una vista con el nombre viejo",
    decided_at: "2026-09-03T10:00:00.000Z" }] });
  return { parent, root, locations };
}

/** La clave del propietario de 7.x en su perfil de usuario y un sobre firmado con ella. */
async function firmante(root) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  await setOwnerProfile({ project: root, scope: "user", field: "signing_public_key", value: JSON.stringify(pem), apply: true, internal: true });
  return (grant) => ({ grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") });
}

const ahora = (offset) => new Date(Date.now() + offset).toISOString();

test("upgrade convierte gates, esperas y decisiones de 7.x al Human-Gate y a decisions[], sin perder ninguna", async (t) => {
  const { root } = await proyecto712(t);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  const units = await unitLocations(root);
  for (const id of ["UNIT-GATE", "UNIT-DECIDIDA", "UNIT-ESPERA", "UNIT-ESCALADA"]) {
    for (const field of ["human_gate", "awaiting_owner", "owner_decisions"]) {
      assert.equal(Object.hasOwn(units.get(id).item, field), false, `${id} conserva ${field}`);
    }
  }
  const initiative = units.get("UNIT-GATE").initiative_id;
  const gate = await readHumanGate(root, initiative);
  const pregunta = (unit) => gate.questions.find((question) => question.affects.includes(unit));

  const pendiente = pregunta("UNIT-GATE");
  assert.deepEqual([pendiente.kind, pendiente.needed_before, pendiente.question, pendiente.answer],
    ["authorization", "close", "¿Aprobar el despliegue a producción?", null]);
  assert.equal(pendiente.source, "nilo");

  const decidida = pregunta("UNIT-DECIDIDA");
  assert.equal(decidida.answer.choice.other, DECIDIDO, "la decisión de 7.x llega como respuesta");
  assert.equal(decidida.answer.answered_at, "2026-09-01T11:00:00.000Z");

  const espera = pregunta("UNIT-ESPERA");
  assert.deepEqual([espera.kind, espera.needed_before, espera.options.map((option) => option.label)], ["decision", "work", ["Sí", "No"]]);
  assert.equal(unitHolds(gate, "UNIT-ESPERA", "work").length, 1, "la espera sigue reteniendo la unit hasta que se responda");

  const escalada = units.get("UNIT-ESCALADA").item.decisions;
  assert.equal(escalada.length, 1);
  assert.equal(escalada[0].role, "owner");
  assert.equal(escalada[0].agent_id, "alex");
  assert.equal(escalada[0].migrated_from, "owner_decisions");
  assert.match(escalada[0].decision, /se renombra o se copia → Se renombra y se deja una vista/);
  assert.equal(pregunta("UNIT-ESCALADA"), undefined, "una escalación resuelta no es una pregunta");

  // Segunda ejecución: nada que migrar.
  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
  assert.equal((await readHumanGate(root, initiative)).questions.length, gate.questions.length);

  // next no pide ninguna firma: la unit retenida espera al gate, que se pregunta en lote.
  const payload = await nextAction({ project: root });
  assert.doesNotMatch(JSON.stringify(payload), /owner:sign|owner:waive|await:owner|passphrase/);
});

test("upgrade convierte las exenciones y atestaciones firmadas que verifican y archiva las demás y los grants", async (t) => {
  const { root } = await proyecto712(t);
  const firmar = await firmante(root);
  const waivers = join(harnessPaths(root).runtime, "quality", "waivers");
  const attestations = join(harnessPaths(root).findings, "UNIT-GATE", "attestations");
  const grants = join(harnessPaths(root).runtime, "grants");
  for (const directory of [waivers, attestations, grants]) await mkdir(directory, { recursive: true });
  const exencion = { id: "exencion-1", issuer: "nilo-owner-waiver", authentication: "passphrase", signed_by: "alex",
    work_item_id: "UNIT-GATE", category: "integration", reason: "La unit no integra ningún servicio externo",
    required_by: [], triggering_paths: [], validations: [], base_sha: "a".repeat(40),
    candidate_head: { commit_sha: "b".repeat(40), tree_sha: "c".repeat(40) }, candidate_sha256: "d".repeat(64),
    not_before: ahora(-60_000), expires_at: ahora(86_400_000) };
  await writeFile(join(waivers, "exencion-1.json"), JSON.stringify(firmar(exencion)), "utf8");
  // Una firma que no verifica no se convierte: se archiva con su motivo.
  const ajena = { ...firmar({ ...exencion, id: "exencion-2" }), signature: Buffer.from("otra").toString("base64") };
  await writeFile(join(waivers, "exencion-2.json"), JSON.stringify(ajena), "utf8");
  const atestacion = { id: "atestacion-1", issuer: "nilo-owner-evidence-attestation", authentication: "passphrase", signed_by: "alex",
    work_item_id: "UNIT-GATE", finding_id: "DIRECT-001", finding_body_sha256: "e".repeat(64),
    lost: [{ field: "evidence", path: "src/a.json", sha256: "f".repeat(64) }], reason: "Evidencia fijada antes de 5.20.1 y reescrita",
    not_before: ahora(-60_000) };
  await writeFile(join(attestations, "DIRECT-001.atestacion-1.json"), JSON.stringify(firmar(atestacion)), "utf8");
  await writeFile(join(grants, "grant-1.json"), JSON.stringify(firmar({ id: "grant-1", issuer: "nilo-owner-signature" })), "utf8");

  await applyUpgrade({ project: root, apply: true });

  const convertida = JSON.parse(await readFile(join(waivers, "exencion-1.json"), "utf8"));
  assert.equal(convertida.waiver_sha256, sha256(convertida.waiver));
  assert.equal(convertida.waiver.issuer, "nilo-auditor-waiver");
  assert.equal(convertida.waiver.migrated_from, "owner-signature");
  assert.deepEqual(convertida.waiver.decided_by, { role: "owner", agent_id: "alex" });
  assert.equal(convertida.waiver.expires_at, exencion.expires_at, "conserva su vigencia");
  assert.equal(Object.hasOwn(convertida.waiver, "authentication"), false);

  const archivo = join(root, ".Nilo", "archive", "owner-signature");
  assert.equal(await exists(join(waivers, "exencion-2.json")), false);
  assert.deepEqual(JSON.parse(await readFile(join(archivo, "quality", "waivers", "exencion-2.json"), "utf8")), ajena, "se archiva tal cual");

  const atestada = JSON.parse(await readFile(join(attestations, "DIRECT-001.atestacion-1.json"), "utf8"));
  assert.equal(atestada.attestation_sha256, sha256(atestada.attestation));
  assert.equal(atestada.attestation.issuer, "nilo-auditor-evidence-attestation");
  assert.equal(atestada.attestation.migrated_from, "owner-signature");

  assert.equal(await exists(grants) && (await readdir(grants)).length > 0, false, "los grants salen del runtime");
  assert.ok(await exists(join(archivo, "grants", "grant-1.json")));

  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
});

test("dos units con el mismo gate de 7.x comparten una pregunta, y una espera que planteaba el gate no la duplica", async (t) => {
  const { root, locations } = await proyecto712(t);
  const mismo = "Aprobar el despliegue a producción";
  const { path, item } = locations.get("UNIT-ESCALADA");
  await writeFile(path, `${JSON.stringify({ ...item, human_gate: mismo,
    awaiting_owner: { question: mismo, asked_by: "developer", asked_at: "2026-09-04T09:00:00.000Z", human_gate: mismo } }, null, 2)}\n`, "utf8");
  await applyUpgrade({ project: root, apply: true });
  const gate = await readHumanGate(root, (await unitLocations(root)).get("UNIT-GATE").initiative_id);
  const iguales = gate.questions.filter((question) => question.question === "¿Aprobar el despliegue a producción?");
  assert.equal(iguales.length, 1);
  assert.deepEqual(iguales[0].affects, ["UNIT-ESCALADA", "UNIT-GATE"]);
  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
});
