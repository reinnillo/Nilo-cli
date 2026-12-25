import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { recordProbe } from "#knowledge/probes";
import { DIMENSIONS, FINDING_CATEGORIES, FINDING_CLASSES, listExplorationFindings, readExplorationFinding, recordExplorationFinding } from "#knowledge/findings-ledger";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-hallazgos-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-hallazgos-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "docs"), { recursive: true });
  await writeFile(join(created, "docs", "README.md"), "# Servicio\n\nArranca con el monolito en el puerto 8080.\n", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Hallazgos", scm: "none" }));
  return resolveProject(created);
}

let sequence = 0;
/** Una sonda registrada con el resumen que haga falta. */
async function probe(root, type, summary, status = "ok") {
  sequence += 1;
  return (await recordProbe(root, { schema_version: "1.0.0", id: `${type}-${String(sequence).padStart(8, "0")}`, type, host: "local", platform: "linux",
    params: {}, started_at: new Date().toISOString(), status, reason: status === "ok" ? null : "no está docker en esta máquina", exit_code: status === "ok" ? 0 : null,
    output: `salida ${sequence}`, summary: status === "ok" ? summary : null })).id;
}

const base = (overrides = {}) => ({ dimension: "operacion", category: "pieza-sin-uso", class: "vigente", severity: "media", subject: "contenedor api-old",
  title: "Una copia vieja del servicio sigue encendida", proof: "Nadie la visitó en dos semanas", impact: "ocupa memoria y el puerto 3100",
  action: "docker rm api-old tras respaldar su volumen", ...overrides });

/** Cada clase con la evidencia mínima que la sostiene, y lo que se le quita para que no la tenga. */
async function classCases(root) {
  const life = await probe(root, "containers", { containers: [{ name: "api-old", state: "running" }] });
  const quiet = await probe(root, "traffic", { route: "/old", window_days: 7, coverage: { days: 14 }, people: 0, bots: 3 });
  const visited = await probe(root, "traffic", { route: "/old", window_days: 7, coverage: { days: 14 }, people: 2 });
  const short = await probe(root, "traffic", { route: "/old", window_days: 7, coverage: { days: 3 }, people: 0 });
  const otherTraffic = await probe(root, "traffic", { route: "/api", window_days: 7, coverage: { days: 14 }, people: 40 });
  const same = await probe(root, "compare", { equal: true, file_sha256: "a".repeat(64), target_sha256: "a".repeat(64) });
  const differ = await probe(root, "compare", { equal: false, file_sha256: "a".repeat(64), target_sha256: "b".repeat(64) });
  const proxy = await probe(root, "proxy", { routes: [{ location: "/old", ports: [4000], listening: false }] });
  const ports = await probe(root, "ports", { listening: [80, 3000] });
  const down = await probe(root, "containers", null, "unavailable");
  return [
    { class: "publicado-sin-registrar", dimension: "despliegue", category: "publicado-sin-registrar", ok: [same], without: [[differ], [down], []] },
    { class: "trabajo-ajeno", dimension: "despliegue", category: "publicado-sin-registrar", ok: [differ], without: [[same], []] },
    { class: "muerto", ok: [life, quiet], without: [[life], [quiet], [life, visited], [life, short], [down, quiet]] },
    { class: "duplicado", dimension: "topologia", category: "servicio-duplicado", ok: [life, quiet, otherTraffic], without: [[life, quiet], [quiet, otherTraffic]] },
    { class: "caida-o-exposicion", dimension: "topologia", category: "ruta-del-proxy", ok: [proxy, ports], without: [[proxy], [ports]] },
    { class: "falsa-alarma", dimension: "seguridad", category: "seguridad", ok: [ports], without: [[], [down]] },
    { class: "vigente", ok: [ports], without: [[], [down]] },
    { class: "mejora", dimension: "pruebas", category: null, ok: [ports], without: [[], [down]] },
  ];
}

const evidence = (ids) => ids.map((id) => ({ probe: id }));

/**
 * La invariante por clase (E1, 18.0.0): sin la evidencia de su clase, el
 * hallazgo se rechaza; con ella, se admite. Toda la familia, no un ejemplo.
 */
test("cada clase se rechaza sin su evidencia y se admite con ella", async (t) => {
  const root = await fixture(t);
  const cases = await classCases(root);
  // «fallo» (I1, 21.7.0) no lo registra un agente: su prueba es la comprobación que corre nilo inspect.
  assert.deepEqual(cases.map((entry) => entry.class).sort(), FINDING_CLASSES.filter((kind) => !["no-verificado", "fallo"].includes(kind)).sort(), "ninguna clase sin probar");
  const anyEvidence = cases.flatMap((entry) => entry.ok);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "fallo" }), evidence: evidence(anyEvidence) } }),
    /fallo exige la comprobación que falla, que sólo registra nilo inspect/);
  for (const entry of cases) {
    const shape = base({ class: entry.class, ...(entry.dimension ? { dimension: entry.dimension } : {}), ...(entry.category !== undefined ? { category: entry.category } : {}) });
    for (const ids of entry.without) {
      await assert.rejects(recordExplorationFinding({ project: root, input: { ...shape, evidence: evidence(ids) } }),
        /FINDING-(?:EVIDENCE-MISSING|INVALID)/, `${entry.class} sin ${ids.join(", ") || "evidencia"}`);
    }
    const { finding } = await recordExplorationFinding({ project: root, input: { ...shape, evidence: evidence(entry.ok) } });
    assert.equal(finding.class, entry.class);
    assert.deepEqual(finding.evidence.map((item) => item.probe), entry.ok);
  }
  assert.deepEqual((await listExplorationFindings(root)).map((finding) => finding.id), cases.map((_, index) => `H-${String(index + 1).padStart(3, "0")}`));
});

test("«muerto» sin tráfico, con logs de menos de 7 días o con visitas de personas no se admite, y lo que no se probó va como no-verificado", async (t) => {
  const root = await fixture(t);
  const life = await probe(root, "ports", { listening: [3100] });
  const short = await probe(root, "traffic", { window_days: 7, coverage: { days: 5 }, people: 0 });
  const narrow = await probe(root, "traffic", { window_days: 3, coverage: { days: 30 }, people: 0 });
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "muerto" }), evidence: evidence([life]) } }),
    /muerto exige una sonda de tráfico de 7 días o más/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "muerto" }), evidence: evidence([life, short]) } }), /cubran 7 días o más/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "muerto" }), evidence: evidence([life, narrow]) } }), /cubran 7 días o más/);
  // El nombre no prueba nada: «-old» con una ruta del repo sigue sin ser muerto.
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "muerto" }), evidence: [{ source: "docs/README.md:3" }] } }),
    /una sonda de vida/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "no-verificado" }), evidence: evidence([life]) } }), /missing/);
  const { finding } = await recordExplorationFinding({ project: root, input: { ...base({ class: "no-verificado", missing: "los logs sólo cubren cinco días" }),
    evidence: evidence([life, short]) } });
  assert.equal(finding.missing, "los logs sólo cubren cinco días");
});

test("la evidencia de una sonda unavailable no prueba nada, y una ruta:línea se guarda con el hash de su fichero", async (t) => {
  const root = await fixture(t);
  const down = await probe(root, "containers", null, "unavailable");
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "vigente" }), evidence: evidence([down]) } }),
    /unavailable\): no prueba nada|quedó unavailable y no cuenta/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "vigente" }), evidence: [{ probe: "ports-ffffffff" }] } }), /no está registrada/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "vigente" }), evidence: [{ source: "docs/README.md:9" }] } }), /no tiene la línea 9/);
  await writeFile(join(root, ".env.prev"), "TOKEN=abc\n", "utf8");
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ class: "vigente" }), evidence: [{ source: ".env.prev:1" }] } }), /fichero sensible/);
  const { finding } = await recordExplorationFinding({ project: root, input: { ...base({ dimension: "practicas", category: "documentacion-que-engana", class: "vigente" }),
    evidence: [{ source: "docs/README.md:3" }] } });
  assert.deepEqual(finding.evidence, [{ file: "docs/README.md", line: 3, sha256: hash("# Servicio\n\nArranca con el monolito en el puerto 8080.\n") }]);
});

test("el texto con secretos se rechaza, y lo que lee el propietario va sin términos técnicos", async (t) => {
  const root = await fixture(t);
  const ports = await probe(root, "ports", { listening: [80] });
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ impact: "la base es postgres://admin:clave-larga@db:5432/app" }), evidence: evidence([ports]) } }),
    /FINDING-SENSITIVE/);
  const usage = await probe(root, "usage", { in_use: false });
  const mutating = base({ class: "vigente", category: "resto", mutates: true, effect: "repositorio", deletes: true, paths: ["dist.prev-1"],
    consequence: "Nada deja de funcionar", evidence: evidence([ports, usage]) });
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...mutating, title: "Borrar `dist.prev-1` del repo" } }), /FINDING-PLAIN-LANGUAGE/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...mutating, consequence: undefined } }), /consequence/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...mutating, paths: [] } }), /paths/);
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...mutating, evidence: evidence([ports]) } }), /sonda usage/, "antes de borrar, una sonda de uso");
  const { finding } = await recordExplorationFinding({ project: root, input: { ...mutating, title: "Una copia vieja de la web sigue en el repo" } });
  assert.deepEqual({ mutates: finding.mutates, effect: finding.effect, deletes: finding.deletes, paths: finding.paths }, { mutates: true, effect: "repositorio", deletes: true, paths: ["dist.prev-1"] });
  // Una categoría que no es de su dimensión no se admite: cada explorador detecta las suyas.
  await assert.rejects(recordExplorationFinding({ project: root, input: { ...base({ dimension: "datos" }), evidence: evidence([ports]) } }), /no es una categoría de datos/);
  assert.equal(FINDING_CATEGORIES.length, 12, "las once de 18.0.0 y arquitectura-del-codigo (A2, 22.8.0)");
  assert.deepEqual(Object.values(DIMENSIONS).flatMap((dimension) => dimension.categories).sort(), [...FINDING_CATEGORIES].sort(), "cada categoría la detecta una dimensión");
});

test("explore:finding registra desde un fichero y anota la initiative de una mejora llevada al flujo", async (t) => {
  const root = await fixture(t);
  const ports = await probe(root, "ports", { listening: [80] });
  await mkdir(join(root, ".Nilo", "exploration", "drafts"), { recursive: true });
  await writeFile(join(root, ".Nilo", "exploration", "drafts", "mejora.json"), JSON.stringify({ ...base({ dimension: "pruebas", category: null, class: "mejora",
    severity: "alta", title: "No hay pruebas de punta a punta", proof: "El repositorio no tiene ninguna" }), evidence: [{ probe: ports }] }), "utf8");
  const created = JSON.parse(execFileSync(process.execPath, [CLI, "explore:finding", "--from", ".Nilo/exploration/drafts/mejora.json", "--project", root], { encoding: "utf8", cwd: root }));
  assert.equal(created.finding.id, "H-001");
  execFileSync(process.execPath, [CLI, "explore:finding", "--id", "H-001", "--request", "pruebas-e2e", "--project", root], { encoding: "utf8" });
  assert.equal((await readExplorationFinding(root, "H-001")).request, "pruebas-e2e");
  const listed = JSON.parse(execFileSync(process.execPath, [CLI, "explore:findings", "--project", root], { encoding: "utf8" }));
  assert.deepEqual(listed.findings.map((finding) => finding.id), ["H-001"]);
  assert.ok((await readFile(join(root, ".Nilo", "exploration", "findings", "H-001.json"), "utf8")).includes("\"class\": \"mejora\""));
});

/**
 * EI2 (1.8.0): las sondas ven la máquina entera. En una carpeta que sólo tenía
 * `.Nilo/`, una base de datos ajena salió como problema del proyecto, con gravedad.
 */
test("lo que está en el equipo y el proyecto no usa se cuenta como un dato: con su relación, sin gravedad y sin proponer nada", async (t) => {
  const root = await fixture(t);
  const ports = await probe(root, "ports", { listening: [5432] });
  const usage = await probe(root, "usage", { in_use: false });
  const ajeno = (overrides = {}) => { const { severity: _severity, ...rest } = base({ belongs_to: "equipo", subject: "puerto 5432", title: "Hay una base de datos abierta en este equipo",
    proof: "Contesta en la red y ninguna parte del proyecto la usa", impact: "0.0.0.0:5432", action: "ninguna",
    relation: "el proyecto no declara puertos ni contenedores", evidence: [{ probe: ports }] }); return { ...rest, ...overrides }; };
  const { finding } = await recordExplorationFinding({ project: root, input: ajeno() });
  assert.deepEqual([finding.belongs_to, finding.severity, finding.mutates], ["equipo", null, false]);
  assert.equal((await recordExplorationFinding({ project: root, input: ajeno({ severity: "alta" }) })).finding.severity, null, "una gravedad no lo vuelve problema");
  for (const [change, problem] of [[{ relation: "" }, /relation/], [{ class: "mejora" }, /no un problema del proyecto/],
    [{ class: "caida-o-exposicion" }, /no un problema del proyecto/], [{ belongs_to: "vecino" }, /belongs_to es/],
    [{ mutates: true, effect: "vivo", consequence: "Se apaga", evidence: [{ probe: ports }, { probe: usage }] }, /no propone cambios/],
    [{ evidence: [{ probe: ports }, { source: "docs/README.md:3" }] }, /es suyo/]]) {
    await assert.rejects(recordExplorationFinding({ project: root, input: ajeno(change) }), problem, JSON.stringify(change));
  }
  const propio = await recordExplorationFinding({ project: root, input: base({ evidence: [{ probe: ports }] }) });
  assert.equal(propio.finding.belongs_to, undefined, "sin decirlo es del proyecto");
  assert.equal(propio.finding.severity, "media");
});
