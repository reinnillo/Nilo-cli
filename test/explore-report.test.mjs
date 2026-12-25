import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classifyExploration } from "#knowledge/explore";
import { recordExplorationFinding } from "#knowledge/findings-ledger";
import { readMemory } from "#knowledge/memory";
import { REPORT_FILE, renderReport, reportStatus, writeExplorationReport } from "#knowledge/exploration-report";
import { classifiedFixture, classifierSession, probe } from "./support/exploration.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-informe-${process.pid}`);

const headings = (text) => text.split("\n").filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
const sectionOf = (text, title) => text.split("\n## ").find((chunk) => chunk.startsWith(title)) ?? "";

/**
 * S2 (18.0.0): el informe sale de los hallazgos, con lo urgente primero y en
 * palabras de todos los días; no se escribe a mano.
 */
test("EXPLORACION.md sale de los hallazgos, en su orden: problemas reales, limpiado, decisión, no verificado y mejoras", async (t) => {
  const { root, findings } = await classifiedFixture(t);
  const ports = await probe(root, "ports", { listening: [80] });
  await recordExplorationFinding({ project: root, input: { dimension: "topologia", category: "servicio-duplicado", class: "no-verificado", severity: "media",
    subject: "api duplicada", title: "Puede haber dos copias del servicio", proof: "Hay dos contenedores con el mismo nombre de servicio",
    impact: "api y api-2", action: "comparar su tráfico", missing: "los registros de visitas sólo cubren tres días", evidence: [{ probe: ports }] } });
  const result = await classifyExploration({ project: root, sessionId: classifierSession(root) });
  assert.equal(result.report, REPORT_FILE);
  const text = await readFile(join(root, REPORT_FILE), "utf8");
  assert.deepEqual(headings(text), ["Problemas reales", "Lo limpiado", "Lo que espera decisión", "Lo no verificado", "Mejoras, por gravedad", "Lo demás"]);
  assert.match(sectionOf(text, "Problemas reales"), /\*\*Una dirección vieja de la web lleva a un servicio apagado\*\* \(alta\)\. .*Espera tu decisión\./,
    "la caída es un problema real, con su estado");
  assert.match(sectionOf(text, "Lo que espera decisión"), /Una copia vieja de la web sigue guardada.*Si se hace: Nada deja de funcionar/);
  assert.match(sectionOf(text, "Lo no verificado"), /Faltó: los registros de visitas sólo cubren tres días\./);
  assert.match(sectionOf(text, "Mejoras, por gravedad"), /No hay pruebas que recorran la aplicación entera/);
  assert.match(sectionOf(text, "Lo demás"), /La web y la API corren en la misma máquina/);
  assert.equal(text.split(findings.ruta.title).length, 2, "cada hallazgo sale una vez");

  assert.deepEqual(await reportStatus(root), { exists: true, stale: false, edited: false, run: "R-001" });
  await writeFile(join(root, REPORT_FILE), `${text}\nUna línea a mano.\n`, "utf8");
  assert.equal((await reportStatus(root)).edited, true, "lo escrito a mano se ve");
  await writeExplorationReport({ project: root });
  assert.equal(await readFile(join(root, REPORT_FILE), "utf8"), text, "regenerado, dice lo que prueba el registro");
  await recordExplorationFinding({ project: root, input: { dimension: "interfaz", class: "mejora", severity: "baja", subject: "contraste",
    title: "Algunos textos se leen mal", proof: "El contraste es bajo en la portada", impact: "a11y", action: "subir contraste", evidence: [{ probe: ports }] } });
  assert.equal((await reportStatus(root)).stale, true, "un hallazgo nuevo deja el informe viejo");
});

test("las mejoras salen por gravedad, lo limpiado tiene su sección y repetir la exploración marca lo resuelto", () => {
  const finding = (id, fields) => ({ id, subject: id, dimension: "operacion", category: "resto", class: "vigente", severity: "media", title: `Hallazgo ${id}`,
    proof: "Probado", impact: "x", action: "y", mutates: false, evidence: [], ...fields });
  const findings = [
    { finding: finding("H-010", { class: "mejora", category: null, severity: "baja", title: "Mejora baja" }), state: "later" },
    { finding: finding("H-011", { class: "mejora", category: null, severity: "critica", title: "Mejora crítica" }), state: "approved" },
    { finding: finding("H-012", { mutates: true, title: "Resto quitado", subject: "web/dist.prev-1" }), state: "cleaned" },
  ];
  const previous = [finding("H-001", { mutates: true, title: "Resto quitado", subject: "web/dist.prev-1" }),
    finding("H-002", { mutates: true, title: "Copia vieja del contenedor", subject: "api-old" }),
    finding("H-003", { class: "mejora", category: null, title: "Mejora crítica", subject: "H-011" })];
  const text = renderReport({ id: "R-002", previous: "R-001" }, { findings, previous }, "2026-10-26T00:00:00Z");
  const improvements = sectionOf(text, "Mejoras, por gravedad");
  assert.ok(improvements.indexOf("Mejora crítica") < improvements.indexOf("Mejora baja"), "por gravedad");
  assert.match(improvements, /Aprobada: entra como pedido al trabajo\./);
  assert.match(sectionOf(text, "Lo limpiado"), /Resto quitado.*Limpiado\./);
  const compared = sectionOf(text, "Frente a la exploración anterior (R-001)");
  assert.match(compared, /- Resuelto: Resto quitado\./, "lo limpiado de la anterior está resuelto");
  assert.match(compared, /- Resuelto: Copia vieja del contenedor\./, "lo que ya no aparece está resuelto");
  assert.match(compared, /- Sigue: Mejora crítica\./);
});

test("lo del equipo va en su sección, y no cuenta como problema, pregunta, memoria ni cambio frente a la anterior (EI2)", async (t) => {
  const { root } = await classifiedFixture(t);
  const ports = await probe(root, "ports", { listening: [5432] });
  const { finding } = await recordExplorationFinding({ project: root, input: { dimension: "seguridad", category: "seguridad", class: "no-verificado", belongs_to: "equipo",
    subject: "puerto 5432", title: "Hay una base de datos abierta en este equipo", proof: "Contesta en la red", impact: "0.0.0.0:5432", action: "ninguna",
    missing: "no se miró si pide contraseña", relation: "el proyecto no declara puertos ni contenedores", evidence: [{ probe: ports }] } });
  const { asked } = await classifyExploration({ project: root, sessionId: classifierSession(root) });
  assert.ok(!asked.some((entry) => entry.finding === finding.id), "no se le pregunta al propietario");
  const text = await readFile(join(root, REPORT_FILE), "utf8");
  assert.equal(text.split(finding.title).length, 2, "sale una vez");
  assert.match(sectionOf(text, "En tu equipo, fuera del proyecto"), /\*\*Hay una base de datos abierta en este equipo\*\*\. Contesta en la red\. Faltó: no se miró si pide contraseña\./);
  assert.match(sectionOf(text, "Problemas reales"), /Una dirección vieja de la web/, "lo del proyecto sigue como antes");
  assert.ok(!(await readMemory(root)).some((entry) => JSON.stringify(entry).includes(finding.title)), "no pasa a la memoria del proyecto");
  const later = renderReport({ id: "R-002", previous: "R-001" }, { findings: [], previous: [finding] });
  assert.doesNotMatch(later, /base de datos/);
});

test("un hallazgo de seguridad que nadie comprobó sale en lo no verificado, con lo que faltó, y no como problema (EI3, 1.8.0)", () => {
  const finding = (id, fields) => ({ id, subject: id, dimension: "seguridad", category: "seguridad", severity: "alta", title: `Hallazgo ${id}`, proof: "Visto", impact: "x", action: "y", mutates: false, evidence: [], ...fields });
  const text = renderReport({ id: "R-001", previous: null }, { findings: [{ finding: finding("H-001", { class: "no-verificado", missing: "no se pudo entrar al servidor" }), state: "noted" },
    { finding: finding("H-002", { class: "vigente" }), state: "noted" }], previous: null });
  assert.match(sectionOf(text, "Lo no verificado"), /Hallazgo H-001.*Faltó: no se pudo entrar al servidor\./);
  assert.match(sectionOf(text, "Problemas reales"), /Hallazgo H-002/);
  assert.doesNotMatch(sectionOf(text, "Problemas reales"), /H-001/);
});
