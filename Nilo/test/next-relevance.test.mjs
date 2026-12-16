import test from "node:test";
import assert from "node:assert/strict";
import { sessionView } from "#work/next-relevance";

/**
 * RD4 (1.6.0): en los turnos intermedios el hook entrega sólo lo que toca a la
 * sesión. La invariante, sobre toda sección que dice de qué initiative es cada
 * entrada: lo de la initiative de la sesión, de su frente o de ninguna se queda;
 * lo de otra se va; lo ambiental nunca cuenta; una sección desconocida se queda.
 */

const SESION = { active: { unit_id: "mia/U-000", initiative_id: "mia", stream: { id: "S-mio" }, focus: { initiative_id: "frente" } }, next: { do: "Seguir" } };

// Cada sección con una entrada propia, una del frente, una sin initiative y una ajena.
const FAMILIA = {
  blockers: (i) => (i ? { block: `${i}/B-000` } : { block: "B-LEGADO" }),
  in_flight: (i) => ({ unit: i ? `${i}/U-001` : "U-LEGADA" }),
  blocks: (i) => ({ block: i ? `${i}/B-001` : "B-LEGADO" }),
  external_needs: (i) => ({ unit: i ? `${i}/U-002` : "U-LEGADA" }),
  external_runs: (i) => (i ? { initiative: i } : { unit: "U-LEGADA" }),
  external_finished: (i) => (i ? { unit: `${i}/U-003` } : {}),
  expired_claims: (i) => ({ unit: i ? `${i}/U-004` : "U-LEGADA" }),
  restructure: (i) => ({ initiative: i ?? null }),
  plan_audit: (i) => ({ initiative: i ?? null }),
  shared_parts: (i) => ({ units: [i ? `${i}/U-005` : "U-LEGADA"] }),
};

test("RD4: de cada sección con initiative se queda lo de la sesión, su frente y lo de ninguna; lo ajeno se va", () => {
  for (const [section, entry] of Object.entries(FAMILIA)) {
    const payload = { ...SESION, [section]: [entry("mia"), entry("frente"), entry(null), entry("otra")] };
    assert.deepEqual(sessionView(payload)[section], [entry("mia"), entry("frente"), entry(null)], section);
    assert.equal(sessionView({ ...SESION, [section]: [entry("otra")] })[section], undefined, `${section}: sólo ajeno, la sección no está`);
  }
});

test("RD4: el lanzamiento y las dependencias bloqueadas se juzgan por su initiative; lo ambiental no cuenta; lo desconocido sí", () => {
  const view = sessionView({ ...SESION, launch: { initiative: "otra" }, blocked_dependencies: { "mia/U-001": ["x"], "otra/U-001": ["y"] },
    elsewhere: { blockers: { X: 3 } }, open_units: 9, held_elsewhere: [1], generated_at: "ahora", reused: { decided_at: "antes" },
    human_gate: { pending: 1 }, seccion_nueva: { algo: 1 } });
  assert.equal(view.launch, undefined);
  assert.deepEqual(view.blocked_dependencies, { "mia/U-001": ["x"] });
  for (const ambiental of ["elsewhere", "open_units", "held_elsewhere", "generated_at", "reused"]) assert.equal(view[ambiental], undefined, ambiental);
  assert.deepEqual(view.human_gate, { pending: 1 });
  assert.deepEqual(view.seccion_nueva, { algo: 1 }, "una sección nueva no se calla por defecto");
  assert.deepEqual(view.next, SESION.next);
  assert.deepEqual(sessionView({ ...SESION, launch: { initiative: "mia" } }).launch, { initiative: "mia" });
});

test("RD4: un frente en pausa toca si es el de la sesión o trabaja una unit suya", () => {
  const propio = { id: "S-mio" };
  const conUnitMia = { id: "S-otro", live_claims: [{ unit: "mia/U-009" }] };
  const ajeno = { id: "S-ajeno", live_claims: [{ unit: "otra/U-001" }] };
  assert.deepEqual(sessionView({ ...SESION, paused_streams: [propio, conUnitMia, ajeno] }).paused_streams, [propio, conUnitMia]);
  assert.equal(sessionView({ ...SESION, paused_streams: [ajeno] }).paused_streams, undefined);
});

test("RD4: sin unit activa, lo de cualquier initiative es ajeno y lo de ninguna sigue tocando", () => {
  const view = sessionView({ next: { do: "Elegir" }, in_flight: [{ unit: "mia/U-001" }, { unit: "U-LEGADA" }] });
  assert.deepEqual(view.in_flight, [{ unit: "U-LEGADA" }]);
});
