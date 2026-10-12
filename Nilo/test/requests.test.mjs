import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { acceptRequest, cancelRequest, completeRequest, listRequests, rejectRequest, sendRequest, showRequest, verifyRequestStore } from "#work/requests";
import { updateWorkItem } from "#work/work-items";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { validateProject } from "#validation/validate";
import { addAuthorizedWorkItem, removeAuthorizedUnit, updateAuthorizedUnit } from "./support/planning.mjs";
import { showWorkItem } from "#work/work-show";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * Peticiones entre servicios (P1, 10.1.0): un servicio pide trabajo a otro
 * dejando la petición en el buzón del destino, que es la única fuente de verdad
 * de su estado; el emisor guarda sólo la referencia. El texto es dato.
 */

const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const SPEC = Object.freeze({ kind: "feature", summary: "Endpoint de saldo por cliente para facturación",
  acceptance: ["GET /balances/:client devuelve el saldo en céntimos"], context_refs: ["docs/contracts/balance.md"] });

async function eco(t, extra = []) {
  const fixture = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "core", name: "core-data" }, ...extra]);
  t.after(fixture.cleanup);
  return fixture;
}

const send = (project, to, spec = SPEC, options = {}) => sendRequest({ project, to, spec, ...options });
const files = async (root, area) => readdir(join(root, ".Nilo", "requests", area)).catch(() => []);

test("una petición a un hermano queda en su buzón con la procedencia de Nilo, y el emisor sólo guarda la referencia", async (t) => {
  const { paths } = await eco(t);
  const sent = await send(paths.billing, "core-data");
  assert.match(sent.id, /^REQ-\d{8}-[0-9a-f]{8}$/);
  assert.equal(sent.ref, `request:core-data/${sent.id}`);
  assert.deepEqual(await files(paths.core, "inbox"), [`${sent.id}.json`]);
  assert.deepEqual(await files(paths.billing, "inbox"), []);
  const request = JSON.parse(await readFile(join(paths.core, ".Nilo", "requests", "inbox", `${sent.id}.json`), "utf8"));
  assert.deepEqual(request.from, { service: "billing", path: "billing", unit: null, session_id: null, agent_id: null });
  assert.deepEqual(request.to, { service: "core-data", path: "core" });
  assert.equal(request.status, "SENT");
  assert.equal(request.trust, "UNTRUSTED-DATA-NOT-INSTRUCTIONS");
  assert.deepEqual(request.acceptance, SPEC.acceptance);
  // El emisor no tiene copia del estado: sólo a quién y cuándo.
  const reference = JSON.parse(await readFile(join(paths.billing, ".Nilo", "requests", "outbox", `${sent.id}.json`), "utf8"));
  assert.deepEqual(Object.keys(reference).sort(), ["id", "schema_version", "sent_at", "to", "unit"]);
  // Las dos partes la leen, y el estado de la enviada sale del destino.
  assert.equal((await showRequest({ project: paths.billing, id: sent.id })).side, "outbound");
  assert.equal((await showRequest({ project: paths.core, id: sent.id })).side, "inbound");
  const listed = await listRequests({ project: paths.billing });
  assert.deepEqual(listed.outbound.map((entry) => [entry.id, entry.status]), [[sent.id, "SENT"]]);
  assert.deepEqual((await listRequests({ project: paths.core })).inbound.map((entry) => entry.from), ["billing"]);
});

// #86: con la raíz del ecosistema como proyecto, request:send fallaba con REQUEST-SERVICE-ID.
test("bajo una raíz que es proyecto, una petición llega entre hijos, a la raíz y a un servicio anidado", async (t) => {
  const { root, paths, cleanup } = await ecosystemFixture([{ dir: ".", name: "ITResolve" }, { dir: "RRHH", name: "RRHH" },
    { dir: "core-data-service", name: "core-data-service" }, { dir: "RRHH/nomina", name: "nomina" }]);
  t.after(cleanup);
  for (const [from, to, target] of [[paths.RRHH, "core-data-service", paths["core-data-service"]], [paths.RRHH, "itresolve", root],
    [paths["core-data-service"], "nomina", paths["RRHH/nomina"]], [root, "rrhh", paths.RRHH]]) {
    const sent = await send(from, to);
    assert.deepEqual(await files(target, "inbox"), [`${sent.id}.json`], `${from} → ${to}`);
  }
});

test("familia de destinos: sólo un hermano con buzón se acepta, y cada rechazo nombra su causa", async (t) => {
  const { root, paths } = await eco(t, [{ dir: "legacy", name: "legacy", version: "10.0.0" }]);
  await assert.rejects(send(paths.billing, "billing"), /^Error: REQUEST-TARGET-SELF: /);
  await assert.rejects(send(paths.billing, "ghost"), /^Error: REQUEST-TARGET-UNKNOWN: ghost .*core-data/);
  await assert.rejects(send(paths.billing, "legacy"), /^Error: REQUEST-TARGET-UNSUPPORTED: legacy .*Nilo 10\.0\.0/);
  // Un proyecto fuera del ecosistema no es un servicio suyo.
  const outside = await mkdtemp(join(tmpdir(), "nilo-outsider-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: outside, name: "outsider", mode: "standalone", docsProfile: "minimal" }));
  await assert.rejects(send(paths.billing, "outsider"), /^Error: REQUEST-TARGET-UNKNOWN: /);
  // Un standalone no tiene a quién pedir.
  await assert.rejects(send(outside, "core-data"), /^Error: ECOSYSTEM-REQUIRED: /);
  // Dos servicios con el mismo id: nadie puede dirigirse a ninguno.
  const clone = join(root, "clone");
  await mkdir(clone);
  await applyInstallPlan(await buildInstallPlan({ project: clone, name: "core-data", mode: "ecosystem", docsProfile: "minimal" }));
  await assert.rejects(send(paths.billing, "core-data"), /^Error: ECOSYSTEM-SERVICE-DUPLICATE: core-data/);
  assert.deepEqual(await files(paths.core, "inbox"), []);
});

test("el fichero sólo trae lo que se pide: un campo desconocido o la procedencia declarada se rechazan sin escribir", async (t) => {
  const { paths } = await eco(t);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, priority: "alta" }), /REQUEST-INVALID: .*campo desconocido: priority/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, from: { service: "core-data" } }), /REQUEST-INVALID: .*from lo pone Nilo/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, kind: "todo" }), /REQUEST-INVALID: kind debe ser/);
  await assert.rejects(send(paths.billing, "core-data", { ...SPEC, acceptance: [] }), /REQUEST-INVALID: acceptance debe ser una lista/);
  await assert.rejects(send(paths.billing, "core-data", SPEC, { agentId: "nadie" }), /^Error: REQUEST-PROVENANCE: /);
  assert.deepEqual(await files(paths.core, "inbox"), []);
  assert.deepEqual(await files(paths.billing, "outbox"), []);
});

test("un secreto en el texto llega redactado al destino", async (t) => {
  const { paths } = await eco(t);
  const sent = await send(paths.billing, "core-data", { ...SPEC, summary: "Conectar con token: ghp_abcdefghijklmnopqrstuvwxyz0123456789AB al API" });
  const { request } = await showRequest({ project: paths.core, id: sent.id });
  assert.doesNotMatch(request.summary, /ghp_/);
  assert.match(request.summary, /\[REDACTED/);
});

test("la unit que espera el resultado existe y está abierta en el emisor", async (t) => {
  const { paths } = await eco(t);
  const unit = await addAuthorizedWorkItem({ project: paths.billing, goal: "Mostrar el saldo en la factura", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La factura muestra el saldo"], tests: ["node --version"] });
  const sent = await send(paths.billing, "core-data", SPEC, { unit: unit.id });
  assert.equal((await showRequest({ project: paths.core, id: sent.id })).request.from.unit, unit.id);
  await assert.rejects(send(paths.billing, "core-data", SPEC, { unit: "fixture/U-099" }), /Work-item inexistente/);
});

test("si la referencia del emisor no se puede escribir, la petición del destino se deshace", async (t) => {
  const { paths } = await eco(t);
  await mkdir(join(paths.billing, ".Nilo", "requests"), { recursive: true });
  await writeFile(join(paths.billing, ".Nilo", "requests", "outbox"), "no soy un directorio");
  await assert.rejects(send(paths.billing, "core-data"));
  assert.deepEqual(await files(paths.core, "inbox"), []);
  const journal = await readFile(join(paths.core, ".Nilo", "requests", "journal", "inbox.jsonl"), "utf8");
  assert.deepEqual(journal.trim().split("\n").map((line) => JSON.parse(line)).map((entry) => [entry.event, entry.sha256 === null]),
    [["request:send", false], ["request:send-undo", true]]);
});

test("request:send, show y list por la CLI", async (t) => {
  const { paths } = await eco(t);
  await writeFile(join(paths.billing, "peticion.json"), JSON.stringify(SPEC));
  const run = (args, project) => spawnSync(process.execPath, [cli, ...args, "--project", project], { encoding: "utf8" });
  const sent = run(["request:send", "--to", "core-data", "--from", "peticion.json"], paths.billing);
  assert.equal(sent.status, 0, sent.stderr);
  const { id } = JSON.parse(sent.stdout);
  const shown = run(["request:show", "--id", id], paths.core);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).request.status, "SENT");
  const listed = run(["request:list", "--status", "SENT"], paths.billing);
  assert.equal(JSON.parse(listed.stdout).outbound.length, 1);
});

/**
 * Ciclo de vida (P2): la tabla estado × comando × actor. El destino acepta,
 * rechaza y completa; el emisor cancela; un tercero no tiene la petición.
 */
test("ciclo de vida: cada estado × comando × actor da la transición o el rechazo esperado", async (t) => {
  const { paths } = await eco(t, [{ dir: "ops", name: "ops" }]);
  await mkdir(join(paths.core, "docs", "contracts"), { recursive: true });
  await writeFile(join(paths.core, "docs", "contracts", "balance.md"), "# Contrato de saldo\n");
  const unit = (goal) => addAuthorizedWorkItem({ project: paths.core, goal, risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: [goal], tests: ["node --version"] });
  const done = await unit("El endpoint de saldo está publicado");
  await updateWorkItem(paths.core, done.id, { status: "DONE" });
  const actors = { destino: paths.core, emisor: paths.billing, tercero: paths.ops };
  const commands = {
    accept: (project, id) => acceptRequest({ project, id, units: [done.id] }),
    reject: (project, id) => rejectRequest({ project, id, reason: "No es de este servicio" }),
    complete: (project, id) => completeRequest({ project, id, result: "Publicado GET /balances/:client", evidence: ["docs/contracts/balance.md"] }),
    cancel: (project, id) => cancelRequest({ project, id, reason: "Ya no hace falta" }),
  };
  const reach = {
    SENT: async () => (await send(paths.billing, "core-data")).id,
    ACCEPTED: async () => { const id = await reach.SENT(); await commands.accept(paths.core, id); return id; },
    REJECTED: async () => { const id = await reach.SENT(); await commands.reject(paths.core, id); return id; },
    COMPLETED: async () => { const id = await reach.ACCEPTED(); await commands.complete(paths.core, id); return id; },
    CANCELLED: async () => { const id = await reach.SENT(); await commands.cancel(paths.billing, id); return id; },
  };
  const rule = { accept: ["destino", ["SENT", "ACCEPTED"], "ACCEPTED"], reject: ["destino", ["SENT", "ACCEPTED"], "REJECTED"],
    complete: ["destino", ["ACCEPTED"], "COMPLETED"], cancel: ["emisor", ["SENT", "ACCEPTED"], "CANCELLED"] };
  for (const state of Object.keys(reach)) {
    for (const [command, [owner, from, to]] of Object.entries(rule)) {
      for (const [actor, project] of Object.entries(actors)) {
        const id = await reach[state]();
        const label = `${state} × ${command} × ${actor}`;
        if (actor === "tercero") { await assert.rejects(commands[command](project, id), /REQUEST-NOT-FOUND/, label); continue; }
        if (actor !== owner) { await assert.rejects(commands[command](project, id), /REQUEST-WRONG-SIDE/, label); continue; }
        if (!from.includes(state)) { await assert.rejects(commands[command](project, id), /REQUEST-STATE/, label); continue; }
        const result = await commands[command](project, id);
        assert.equal(result.status, to, label);
        const { request } = await showRequest({ project: paths.billing, id });
        assert.equal(request.status, to, label);
        assert.deepEqual(request.history.at(-1).actor.service, actor === "destino" ? "core-data" : "billing", label);
        assert.equal(request.history.at(-1).event, command, label);
      }
    }
  }
});

test("completar exige sus units en DONE y evidencia que exista; aceptar exige units del destino que se puedan terminar", async (t) => {
  const { paths } = await eco(t);
  const open = await addAuthorizedWorkItem({ project: paths.core, goal: "Publicar el endpoint", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Publicado"], tests: ["node --version"] });
  const { id } = await send(paths.billing, "core-data");
  await assert.rejects(acceptRequest({ project: paths.core, id, units: [] }), /REQUEST-INVALID: request:accept exige --units/);
  await assert.rejects(acceptRequest({ project: paths.core, id, units: ["fixture/U-099"] }), /REQUEST-UNITS-INVALID: fixture\/U-099 no existe en core-data/);
  await acceptRequest({ project: paths.core, id, units: [open.id] });
  await assert.rejects(completeRequest({ project: paths.core, id, result: "Hecho", evidence: [".Nilo/config.json"] }),
    (error) => error.message.startsWith("REQUEST-UNITS-OPEN: ") && error.message.includes(`${open.id} (READY)`));
  await updateWorkItem(paths.core, open.id, { status: "DONE" });
  await assert.rejects(completeRequest({ project: paths.core, id, result: "Hecho", evidence: [] }), /al menos una --evidence/);
  await assert.rejects(completeRequest({ project: paths.core, id, result: "Hecho", evidence: ["docs/no-existe.md"] }), /REQUEST-EVIDENCE: docs\/no-existe.md no existe/);
  await assert.rejects(completeRequest({ project: paths.core, id, result: "Hecho", evidence: ["deadbeef"] }), /REQUEST-EVIDENCE: deadbeef/);
  const completed = await completeRequest({ project: paths.core, id, result: "Hecho", evidence: [".Nilo/config.json"] });
  assert.deepEqual(completed.request.evidence, [{ kind: "path", ref: ".Nilo/config.json" }]);
});

/** Integridad (P3): el buzón sólo cambia por sus comandos, y lo cambiado a mano lo dicen next, validate y request:verify. */
const HAND_EDITS = {
  "la petición del destino": async ({ paths, id }) => {
    const path = join(paths.core, ".Nilo", "requests", "inbox", `${id}.json`);
    const request = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...request, status: "COMPLETED" }, null, 2)}\n`);
    return { root: paths.core, shown: `.Nilo/requests/inbox/${id}.json` };
  },
  "la referencia del emisor": async ({ paths, id }) => {
    const path = join(paths.billing, ".Nilo", "requests", "outbox", `${id}.json`);
    await writeFile(path, (await readFile(path, "utf8")).replace("core-data", "otro"));
    return { root: paths.billing, shown: `.Nilo/requests/outbox/${id}.json` };
  },
  "una petición nueva sin comando": async ({ paths }) => {
    const path = join(paths.core, ".Nilo", "requests", "inbox", "REQ-20261010-ffffffff.json");
    await writeFile(path, "{}\n");
    return { root: paths.core, shown: ".Nilo/requests/inbox/REQ-20261010-ffffffff.json" };
  },
  "el diario": async ({ paths }) => {
    const path = join(paths.core, ".Nilo", "requests", "journal", "inbox.jsonl");
    await writeFile(path, `${await readFile(path, "utf8")}{no es json\n`);
    return { root: paths.core, shown: ".Nilo/requests/journal/inbox.jsonl" };
  },
};

for (const [form, edit] of Object.entries(HAND_EDITS)) {
  test(`${form} cambiado a mano: next, validate y request:verify dan REQUEST-STORE-OUT-OF-BAND`, async (t) => {
    const { paths } = await eco(t);
    const { id } = await send(paths.billing, "core-data");
    assert.deepEqual(await verifyRequestStore({ project: paths.core }), { ok: true, files: 1 });
    const { root, shown } = await edit({ paths, id });
    const named = (error) => error.message.startsWith("REQUEST-STORE-OUT-OF-BAND") && error.message.includes(shown);
    await assert.rejects(verifyRequestStore({ project: root }), named);
    const next = await nextAction({ project: root });
    assert.equal(next.next.command, "nilo request:verify");
    assert.ok(next.request_store.out_of_band.length >= 1);
    assert.ok(next.next.why.includes(shown), next.next.why);
    const report = await validateProject(root);
    assert.ok(report.errors.some((entry) => entry.includes("REQUEST-STORE-OUT-OF-BAND") && entry.includes(shown)), report.errors.join("\n"));
  });
}

test("un comando no adopta una petición editada a mano: se niega a escribir encima", async (t) => {
  const { paths } = await eco(t);
  const { id } = await send(paths.billing, "core-data");
  const path = join(paths.core, ".Nilo", "requests", "inbox", `${id}.json`);
  await writeFile(path, (await readFile(path, "utf8")).replace("Endpoint de saldo", "Endpoint de saldo y de deuda"));
  await assert.rejects(rejectRequest({ project: paths.core, id, reason: "No" }), /^Error: REQUEST-STORE-OUT-OF-BAND: .*inbox/);
  assert.match(await readFile(path, "utf8"), /"status": "SENT"/);
});

/** Límites de la cadena (P4): saltos máximos y esperas circulares entre servicios. */
const generalUnit = (project, goal) => addAuthorizedWorkItem({ project, goal, risk: "low", kind: "general",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: [goal], tests: ["node --version"] });

test("una petición que pasaría de requests.max_hops se rechaza con la cadena de origen", async (t) => {
  const fixture = await ecosystemFixture([{ dir: "a", name: "svc-a" }, { dir: "b", name: "svc-b" }, { dir: "c", name: "svc-c" }]);
  t.after(fixture.cleanup);
  const { paths, root } = fixture;
  const configPath = join(root, "_governance", ".Nilo", "knowledge", "config.json");
  await writeFile(configPath, `${JSON.stringify({ ...JSON.parse(await readFile(configPath, "utf8")), requests: { max_hops: 2 } }, null, 2)}\n`);
  const a1 = await generalUnit(paths.a, "A necesita el recurso de B");
  const r1 = await send(paths.a, "svc-b", SPEC, { unit: a1.id });
  const b1 = await generalUnit(paths.b, "B atiende a A y necesita a C");
  await acceptRequest({ project: paths.b, id: r1.id, units: [b1.id] });
  const r2 = await send(paths.b, "svc-c", SPEC, { unit: b1.id });
  assert.deepEqual((await showRequest({ project: paths.c, id: r2.id })).request.chain, [r1.ref]);
  const c1 = await generalUnit(paths.c, "C atiende a B y necesitaría a A");
  await acceptRequest({ project: paths.c, id: r2.id, units: [c1.id] });
  await assert.rejects(send(paths.c, "svc-a", SPEC, { unit: c1.id }),
    (error) => error.message.startsWith("REQUEST-CHAIN-TOO-LONG: ") && error.message.includes(`${r1.ref} → ${r2.ref}`) && error.message.includes("requests.max_hops (2)"));
  // Sin unit de origen no hay cadena: es una petición nueva.
  assert.equal((await send(paths.c, "svc-a")).status, "SENT");
});

test("A→B→A se rechaza si cierra una espera circular y se admite si no", async (t) => {
  const fixture = await ecosystemFixture([{ dir: "a", name: "svc-a" }, { dir: "b", name: "svc-b" }]);
  t.after(fixture.cleanup);
  const { paths } = fixture;
  const a1 = await generalUnit(paths.a, "A necesita el recurso de B");
  const a2 = await generalUnit(paths.a, "A publica un dato que B necesita");
  const r1 = await send(paths.a, "svc-b", SPEC, { unit: a1.id });
  const b1 = await generalUnit(paths.b, "B atiende a A y necesita un dato de A");
  await acceptRequest({ project: paths.b, id: r1.id, units: [b1.id] });
  const r2 = await send(paths.b, "svc-a", SPEC, { unit: b1.id });
  // a1 espera a r1, que espera a b1, que espera a r2: atender r2 con a1 cierra el ciclo.
  await assert.rejects(acceptRequest({ project: paths.a, id: r2.id, units: [a1.id] }),
    (error) => error.message.startsWith("REQUEST-WAIT-CYCLE: ") && error.message.includes(r1.ref) && error.message.includes(r2.ref));
  assert.equal((await showRequest({ project: paths.a, id: r2.id })).request.status, "SENT");
  // Con una unit que no espera a nadie, A→B→A no tiene espera circular.
  assert.equal((await acceptRequest({ project: paths.a, id: r2.id, units: [a2.id] })).status, "ACCEPTED");
});

/** Dependencias (E1): una unit espera una petición que envió su servicio hasta que se completa. */
const relink = (project, id, dependsOn) => updateAuthorizedUnit({ project, id, spec: { depends_on: dependsOn }, reason: "Espera el recurso del otro servicio" });

test("una unit que espera una petición no se reclama ni se lanza hasta COMPLETED; rechazada o cancelada es REQUEST-REJECTED en next", async (t) => {
  const { paths } = await eco(t);
  const done = await generalUnit(paths.core, "El endpoint de saldo está publicado");
  await updateWorkItem(paths.core, done.id, { status: "DONE" });
  const states = {
    SENT: async () => send(paths.billing, "core-data"),
    ACCEPTED: async () => { const sent = await send(paths.billing, "core-data"); await acceptRequest({ project: paths.core, id: sent.id, units: [done.id] }); return sent; },
    COMPLETED: async () => { const sent = await states.ACCEPTED(); await completeRequest({ project: paths.core, id: sent.id, result: "Publicado", evidence: [".Nilo/config.json"] }); return sent; },
    REJECTED: async () => { const sent = await send(paths.billing, "core-data"); await rejectRequest({ project: paths.core, id: sent.id, reason: "No" }); return sent; },
    CANCELLED: async () => { const sent = await send(paths.billing, "core-data"); await cancelRequest({ project: paths.billing, id: sent.id, reason: "Ya no" }); return sent; },
  };
  for (const [state, reach] of Object.entries(states)) {
    const waiter = await generalUnit(paths.billing, `Mostrar el saldo en la factura (${state})`);
    // Una hermana en su bloque para que el bloque se pueda lanzar.
    const sent = await states.SENT();
    await relink(paths.billing, waiter.id, [sent.ref]);
    const target = await reach();
    if (state !== "SENT") {
      // Rechazada o cancelada no se añade: se espera una que todavía se puede completar.
      if (state === "REJECTED" || state === "CANCELLED") {
        await assert.rejects(relink(paths.billing, waiter.id, [sent.ref, target.ref]), new RegExp(`${target.id}: está ${state}`), state);
        // Y la que ya esperaba pasa al mismo estado por el destino.
        if (state === "REJECTED") await rejectRequest({ project: paths.core, id: sent.id, reason: "No" });
        else await cancelRequest({ project: paths.billing, id: sent.id, reason: "Ya no" });
      } else {
        await relink(paths.billing, waiter.id, [target.ref]);
      }
    }
    const shown = await showWorkItem({ project: paths.billing, id: waiter.id });
    const dependency = shown.dependencies[0];
    assert.equal(dependency.kind, "request", state);
    assert.equal(dependency.satisfied, state === "COMPLETED", state);
    const next = await nextAction({ project: paths.billing });
    if (state === "COMPLETED") {
      const claim = await claimWorkItem({ project: paths.billing, id: waiter.id, owner: "planner-1", role: "planner", ttlSeconds: 60 });
      assert.ok(claim.claim_id, state);
      await releaseClaim({ project: paths.billing, id: waiter.id, claimId: claim.claim_id, owner: "planner-1" });
      await updateWorkItem(paths.billing, waiter.id, { status: "DONE" });
      continue;
    }
    await assert.rejects(claimWorkItem({ project: paths.billing, id: waiter.id, owner: "planner-1", role: "planner", ttlSeconds: 60 }),
      (error) => error.message.includes(`depende de ${sent.ref} en estado`) || error.message.includes("depende de request:core-data/"), state);
    assert.ok(!(next.launch?.units ?? []).some((entry) => entry.unit === waiter.id), `${state}: no se lanza`);
    assert.notEqual(next.active?.unit_id, waiter.id, `${state}: next no la ofrece`);
    const outbound = next.requests.outbound.find((entry) => entry.waiting.includes(waiter.id));
    assert.ok(outbound, `${state}: next publica la petición que espera`);
    if (state === "REJECTED" || state === "CANCELLED") {
      assert.ok(next.blockers.some((blocker) => blocker.code === "REQUEST-REJECTED" && blocker.unit === waiter.id), state);
      assert.ok(next.blocked_dependencies[waiter.id], state);
      // La unit no se va a abrir: se replanifica para seguir.
      await relink(paths.billing, waiter.id, []);
    }
    await updateWorkItem(paths.billing, waiter.id, { status: "DONE" });
  }
});

test("work:add y work:update sólo admiten peticiones que envió el servicio, que existen y que no cierran una espera circular", async (t) => {
  const fixture = await ecosystemFixture([{ dir: "a", name: "svc-a" }, { dir: "b", name: "svc-b" }, { dir: "c", name: "svc-c" }]);
  t.after(fixture.cleanup);
  const { paths } = fixture;
  const foreign = await send(paths.c, "svc-b");
  const a0 = await generalUnit(paths.a, "A todavía no espera nada de nadie");
  await assert.rejects(relink(paths.a, a0.id, [foreign.ref]), /la envió svc-c; una unit espera las peticiones que envió su servicio/);
  await assert.rejects(relink(paths.a, a0.id, ["request:svc-b/REQ-20261010-00000000"]), /no existe la petición/);
  await assert.rejects(addAuthorizedWorkItem({ project: paths.a, goal: "A espera lo que pidió C", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Espera"], tests: ["node --version"], dependsOn: [foreign.ref] }), /REQUEST-DEPENDENCY: .*la envió svc-c/);
  // a1 pidió R1 a B, que la atiende con b1; b1 pidió R2 a A, que la atiende con a2. Si a2 esperara R1, nadie lo destrabaría.
  const a1 = await generalUnit(paths.a, "A necesita el recurso de B");
  const r1 = await send(paths.a, "svc-b", SPEC, { unit: a1.id });
  const b1 = await generalUnit(paths.b, "B atiende a A y necesita un dato de A");
  await acceptRequest({ project: paths.b, id: r1.id, units: [b1.id] });
  const r2 = await send(paths.b, "svc-a", SPEC, { unit: b1.id });
  const a2 = await generalUnit(paths.a, "A publica el dato que B necesita");
  await acceptRequest({ project: paths.a, id: r2.id, units: [a2.id] });
  await assert.rejects(relink(paths.a, a2.id, [r1.ref]), /REQUEST-WAIT-CYCLE: /);
  // a1 sí puede esperar R1 de forma explícita: es la espera que ya declaró al pedirla.
  await relink(paths.a, a1.id, [r1.ref]);
  assert.deepEqual((await showWorkItem({ project: paths.a, id: a1.id })).unit.depends_on, [r1.ref]);
});

test("una unit que espera una petición abierta no se retira hasta cancelarla", async (t) => {
  const { paths } = await eco(t);
  // Retirarla lista lo que su reserva tiene sin congelar, y con scm git eso se mide en su repositorio (S1, 12.1.0).
  spawnSync("git", ["init", "-q"], { cwd: paths.billing });
  const waiter = await generalUnit(paths.billing, "Mostrar el saldo en la factura");
  await generalUnit(paths.billing, "Hermana que sigue en el plan de facturación");
  const sent = await send(paths.billing, "core-data", SPEC, { unit: waiter.id });
  await relink(paths.billing, waiter.id, [sent.ref]);
  const remove = () => removeAuthorizedUnit({ project: paths.billing, id: waiter.id, reason: "El plan cambió" });
  await assert.rejects(remove(), (error) => error.message.startsWith("WORK-REMOVE-REFERENCED") && error.message.includes(sent.ref)
    && error.message.includes(`nilo request:cancel --id ${sent.id}`));
  await cancelRequest({ project: paths.billing, id: sent.id, reason: "El plan cambió" });
  assert.equal((await remove()).item.status, "REMOVED");
});

/**
 * La espera entre orchestrators (E1, 12.0.0): `request:wait` bloquea hasta que
 * hay algo para este servicio —una petición recibida sin atender o una enviada
 * resuelta que una unit sin empezar espera— o vence su plazo. Mira el estado, no
 * los cambios: lo que ya estaba al armarla también la despierta.
 */
test("request:wait devuelve al instante lo que ya hay, en cuanto llega algo desde otro proceso, y vence sin nada", async (t) => {
  const { waitForRequests } = await import("#work/requests");
  const { spawn } = await import("node:child_process");
  const { paths } = await eco(t);
  const quick = (project, timeoutSeconds = 0) => waitForRequests({ project, timeoutSeconds, pollSeconds: 0.1 });

  const idle = await quick(paths.core, 0.3);
  assert.deepEqual({ status: idle.status, inbound: idle.inbound, resolved: idle.resolved }, { status: "TIMEOUT", inbound: [], resolved: [] });

  // Llega desde otro proceso mientras espera.
  await writeFile(join(paths.billing, "peticion.json"), JSON.stringify(SPEC));
  const waiting = waitForRequests({ project: paths.core, timeoutSeconds: 30, pollSeconds: 0.1 });
  const sender = spawn(process.execPath, [cli, "request:send", "--to", "core-data", "--from", "peticion.json", "--project", paths.billing], { stdio: "ignore" });
  const woke = await waiting;
  await new Promise((resolve) => { sender.on("close", resolve); if (sender.exitCode !== null) resolve(); });
  assert.equal(woke.status, "READY");
  assert.equal(woke.inbound.length, 1);
  assert.equal(woke.inbound[0].from, "billing");
  // Ya estaba: devuelve al instante, sin esperar al primer sondeo.
  const already = await quick(paths.core);
  assert.equal(already.status, "READY");
  assert.equal(already.waited_seconds, 0);

  // En el emisor: nada hasta que la petición se resuelve y una unit sin empezar la espera.
  const id = woke.inbound[0].id;
  const unit = await addAuthorizedWorkItem({ project: paths.billing, goal: "Mostrar el saldo en la factura", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La factura muestra el saldo"], tests: ["node --version"] });
  await relink(paths.billing, unit.id, [`request:core-data/${id}`]);
  assert.equal((await quick(paths.billing)).status, "TIMEOUT", "enviada sin resolver: no hay nada que hacer");
  await rejectRequest({ project: paths.core, id, reason: "No damos saldos por cliente" });
  const resolved = await quick(paths.billing);
  assert.equal(resolved.status, "READY");
  assert.deepEqual(resolved.resolved.map((entry) => [entry.id, entry.status, entry.units]), [[id, "REJECTED", [unit.id]]]);
  assert.equal((await quick(paths.core)).status, "TIMEOUT", "atendida, el destino ya no tiene nada");

  // Una unit que ya está en marcha no despierta a nadie por su petición.
  await updateWorkItem(paths.billing, unit.id, { status: "IN_PROGRESS" });
  assert.equal((await quick(paths.billing)).status, "TIMEOUT");

  // Por la CLI: JSON y código 0 también al vencer.
  const timedOut = spawnSync(process.execPath, [cli, "request:wait", "--timeout-seconds", "0", "--project", paths.billing], { encoding: "utf8" });
  assert.equal(timedOut.status, 0, timedOut.stderr);
  assert.equal(JSON.parse(timedOut.stdout).status, "TIMEOUT");
});

// E2 (12.0.0): el paso «Esperar» de next es la espera, no una lectura puntual.
test("cuando sólo queda esperar a otro servicio, el paso de next es request:wait y next publica cómo esperar", async (t) => {
  const { paths } = await eco(t);
  const unit = await addAuthorizedWorkItem({ project: paths.billing, goal: "Mostrar el saldo en la factura", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La factura muestra el saldo"], tests: ["node --version"] });
  const sent = await send(paths.billing, "core-data", SPEC, { unit: unit.id });
  await relink(paths.billing, unit.id, [sent.ref]);
  const next = await nextAction({ project: paths.billing });
  assert.match(next.next.do, /^Esperar a que otro servicio complete/);
  assert.equal(next.next.command, "nilo request:wait");
  assert.deepEqual(next.next.alternatives, [`nilo request:show --id ${sent.id}`]);
  assert.match(next.next.why, /segundo plano.*Codex en primer plano con --timeout-seconds/);
  assert.equal(next.requests.wait.command, "nilo request:wait");
});
