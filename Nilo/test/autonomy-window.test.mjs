import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { activateAutonomy, autonomyWindow, deactivateAutonomy, localIso, parseLocalInstant, windowRemainingMs } from "#autonomy/window";
import { autonomyStatus } from "#autonomy/autonomy";

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo window "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { NILO_HOME: join(directory, "nilo-home") };
}

// Las horas son locales de la máquina que corre la prueba: se construyen con el mismo módulo, en cualquier zona.
const at = (day, time) => parseLocalInstant(day, time, "instante");
const on = (env, now, ...positionals) => activateAutonomy({ positionals, env, now });

test("isActive con reloj inyectado: sin periodo, antes, dentro, en el instante del final, después y tras off (M2)", async (t) => {
  const env = await home(t);
  assert.equal((await autonomyWindow({ env, now: at("2026-11-22", "21:00") })).state, "off", "sin fichero, apagada");
  const activated = await on(env, at("2026-11-22", "20:00"), "2026-11-22", "22:00", "2026-11-23", "07:00");
  assert.equal(activated.status, "scheduled");
  assert.equal(activated.window.duration, "9 h");
  assert.match(activated.why, /hora de .+, 9 h/);
  const state = async (day, time) => (await autonomyWindow({ env, now: at(day, time) }));
  assert.equal((await state("2026-11-22", "21:59")).state, "pending");
  assert.equal((await state("2026-11-22", "21:59")).starts_in_minutes, 1);
  assert.equal((await state("2026-11-22", "22:00")).active, true, "en el inicio ya está activa");
  assert.equal((await state("2026-11-23", "06:59")).remaining_minutes, 1);
  assert.equal((await state("2026-11-23", "07:00")).active, false, "en el instante del final ya no lo está");
  assert.equal((await state("2026-11-23", "07:00")).state, "ended");
  assert.equal(await windowRemainingMs({ env, now: at("2026-11-23", "06:30") }), 30 * 60_000);
  assert.equal(await windowRemainingMs({ env, now: at("2026-11-23", "08:00") }), 0);

  const closed = await deactivateAutonomy({ env, now: at("2026-11-23", "01:00") });
  assert.equal(closed.status, "closed");
  assert.equal((await state("2026-11-23", "01:00")).state, "closed");
  assert.equal((await state("2026-11-23", "03:00")).active, false, "tras off, apagada aunque el periodo original siguiera");
  assert.equal((await deactivateAutonomy({ env, now: at("2026-11-23", "02:00") })).status, "off", "un segundo off no cambia nada");
});

test("on rechaza argumentos que faltan, fechas u horas imposibles, un final no posterior al inicio y un final pasado (M2)", async (t) => {
  const env = await home(t);
  const now = at("2026-11-22", "12:00");
  await assert.rejects(on(env, now, "2026-11-22", "22:00", "2026-11-23"), /AUTONOMY-WINDOW-INVALID: .*el final es obligatorio/);
  await assert.rejects(on(env, now), /AUTONOMY-WINDOW-INVALID/);
  await assert.rejects(on(env, now, "2026-02-30", "10:00", "2026-03-02", "10:00"), /el inicio 2026-02-30 10:00 no existe/);
  await assert.rejects(on(env, now, "2026-11-22", "25:00", "2026-11-23", "07:00"), /el inicio 2026-11-22 25:00 no existe/);
  await assert.rejects(on(env, now, "22-11-2026", "22:00", "2026-11-23", "07:00"), /AAAA-MM-DD HH:MM/);
  await assert.rejects(on(env, now, "2026-11-22", "9:00", "2026-11-23", "07:00"), /AAAA-MM-DD HH:MM/);
  await assert.rejects(on(env, now, "2026-11-22", "22:00", "2026-11-22", "22:00"), /tiene que ser posterior al inicio/);
  await assert.rejects(on(env, now, "2026-11-22", "22:00", "2026-11-22", "21:00"), /tiene que ser posterior al inicio/);
  await assert.rejects(on(env, now, "2026-11-21", "08:00", "2026-11-22", "11:00"), /ya pasó/);
  assert.equal((await autonomyWindow({ env, now })).state, "off", "nada rechazado deja un periodo");
});

test("un on nuevo reemplaza al anterior y lo dice; un inicio pasado activa en el acto; una sesión desatendida no toca su periodo (M2)", async (t) => {
  const env = await home(t);
  const now = at("2026-11-22", "12:00");
  await on(env, now, "2026-11-22", "22:00", "2026-11-23", "07:00");
  const replaced = await on(env, now, "2026-11-22", "08:00", "2026-11-22", "18:00");
  assert.equal(replaced.status, "active", "el inicio ya pasó: activa ya");
  assert.deepEqual(replaced.replaced, { kind: "once", starts_at: localIso(at("2026-11-22", "22:00")), ends_at: localIso(at("2026-11-23", "07:00")) });
  assert.equal((await autonomyWindow({ env, now })).ends_at, localIso(at("2026-11-22", "18:00")));
  const unattended = { ...env, NILO_UNATTENDED: "wake-1" };
  await assert.rejects(on(unattended, now, "2026-11-22", "08:00", "2026-11-30", "18:00"), /AUTONOMY-UNATTENDED-FORBIDDEN: activar la autonomía/);
  await assert.rejects(deactivateAutonomy({ env: unattended, now }), /AUTONOMY-UNATTENDED-FORBIDDEN: apagar la autonomía/);
  const status = await autonomyStatus({ env, now, platform: "linux" });
  assert.equal(status.window.active, true);
  assert.equal(status.window.remaining_minutes, 360);
  assert.ok(status.window.zone);
});

test("H1: el horario diario en la zona del propietario: sin cruzar la medianoche, cruzándola, el instante del final y la próxima ocurrencia", async (t) => {
  const env = await home(t);
  const utc = (iso) => new Date(iso);
  // El caso del propietario: de 01:00 a 09:00 en Panamá (UTC-5), con la máquina en cualquier zona.
  const set = await activateAutonomy({ daily: ["01:00", "09:00"], zone: "America/Panama", env, now: utc("2026-11-24T12:00:00Z") });
  assert.equal(set.status, "active", "las 07:00 de Panamá están dentro");
  assert.equal(set.window.duration, "8 h");
  const state = async (iso) => autonomyWindow({ env, now: utc(iso) });
  assert.equal((await state("2026-11-24T05:59:00Z")).state, "pending", "00:59 en Panamá");
  assert.equal((await state("2026-11-24T06:00:00Z")).active, true, "01:00 en Panamá: empieza");
  const inside = await state("2026-11-24T13:30:00Z");
  assert.deepEqual([inside.starts_at, inside.ends_at], ["2026-11-24T01:00:00-05:00", "2026-11-24T09:00:00-05:00"]);
  assert.deepEqual([inside.machine.starts_at.length > 0, inside.zone, inside.schedule], [true, "America/Panama", { start: "01:00", end: "09:00" }]);
  assert.equal((await state("2026-11-24T14:00:00Z")).active, false, "09:00 en Panamá: en el instante del final ya no");
  const after = await state("2026-11-24T14:00:00Z");
  assert.equal(after.starts_at, "2026-11-25T01:00:00-05:00", "la próxima ocurrencia es la del día siguiente");
  assert.equal(await windowRemainingMs({ env, now: utc("2026-11-24T13:00:00Z") }), 60 * 60_000, "el tope de la sesión llega al final de la ocurrencia");

  // Uno que cruza la medianoche pertenece al día en que empieza.
  await activateAutonomy({ daily: ["22:00", "07:00"], zone: "UTC", env, now: utc("2026-11-24T12:00:00Z") });
  const night = await state("2026-11-25T03:00:00Z");
  assert.deepEqual([night.active, night.starts_at, night.ends_at], [true, "2026-11-24T22:00:00+00:00", "2026-11-25T07:00:00+00:00"]);
  assert.equal((await state("2026-11-25T07:00:00Z")).active, false);
  assert.equal((await state("2026-11-25T21:59:00Z")).starts_in_minutes, 1);
});

test("H1: en una zona con cambio de hora, la hora que se salta se corre y la que se repite cuenta una vez; una zona que no existe se rechaza; el 1.0.0 se lee como una sola vez", async (t) => {
  const { zonedInstant, isoInZone } = await import("#autonomy/window");
  const env = await home(t);
  // Nueva York, 2026-03-08: de 02:00 se salta a 03:00. Las 02:30 no existen: se corren una hora.
  const gap = zonedInstant({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, "America/New_York");
  assert.deepEqual([gap.exists, isoInZone(gap.at, "America/New_York")], [false, "2026-03-08T03:30:00-04:00"]);
  // 2026-11-01: la 01:30 se repite; cuenta la primera.
  const repeated = zonedInstant({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, "America/New_York");
  assert.deepEqual([repeated.exists, isoInZone(repeated.at, "America/New_York")], [true, "2026-11-01T01:30:00-04:00"]);
  await activateAutonomy({ daily: ["02:30", "05:00"], zone: "America/New_York", env, now: new Date("2026-03-07T12:00:00Z") });
  const skipped = await autonomyWindow({ env, now: new Date("2026-03-08T07:00:00Z") });
  assert.equal(skipped.starts_at, "2026-03-08T03:30:00-04:00", "la ocurrencia del día del salto empieza a la siguiente hora válida");
  await assert.rejects(activateAutonomy({ daily: ["01:00", "09:00"], zone: "Marte/Olympus", env }), /AUTONOMY-ZONE-INVALID/);
  await assert.rejects(activateAutonomy({ daily: ["25:00", "09:00"], zone: "UTC", env }), /AUTONOMY-WINDOW-INVALID: .*HH:MM/);
  await assert.rejects(activateAutonomy({ daily: ["09:00", "09:00"], zone: "UTC", env }), /inicio y un final distintos/);
  // Una sola vez, en la zona del propietario.
  const once = await activateAutonomy({ positionals: ["2026-11-24", "22:00", "2026-11-25", "06:00"], zone: "America/Panama", env, now: new Date("2026-11-24T12:00:00Z") });
  assert.deepEqual([once.window.kind, once.window.starts_at], ["once", "2026-11-24T22:00:00-05:00"]);
  // Un registro de 21.6.0 (1.0.0, sin kind) se lee como una sola vez.
  const { writeJsonAtomic } = await import("#core/json");
  const { machinePaths } = await import("#autonomy/machine");
  await writeJsonAtomic(machinePaths(env).window, { schema_version: "1.0.0", starts_at: "2026-11-24T10:00:00Z", ends_at: "2026-11-24T12:00:00Z", zone: "UTC", set_by: "owner" });
  assert.deepEqual([(await autonomyWindow({ env, now: new Date("2026-11-24T11:00:00Z") })).kind, (await autonomyWindow({ env, now: new Date("2026-11-24T11:00:00Z") })).active], ["once", true]);
});

test("H1: off suspende el horario dentro y fuera de su ocurrencia hasta un on nuevo, que lo reactiva y lo dice", async (t) => {
  const env = await home(t);
  const utc = (iso) => new Date(iso);
  await activateAutonomy({ daily: ["01:00", "09:00"], zone: "UTC", env, now: utc("2026-11-24T00:00:00Z") });
  const off = await deactivateAutonomy({ env, now: utc("2026-11-24T03:00:00Z") });
  assert.equal(off.status, "suspended");
  assert.equal((await autonomyWindow({ env, now: utc("2026-11-24T03:00:01Z") })).active, false, "cierra la ocurrencia en curso");
  assert.equal((await autonomyWindow({ env, now: utc("2026-11-25T02:00:00Z") })).state, "suspended", "y no vuelve a abrirse sola");
  assert.equal((await deactivateAutonomy({ env, now: utc("2026-11-25T02:00:00Z") })).status, "off", "un segundo off no cambia nada");
  const again = await activateAutonomy({ daily: ["01:00", "09:00"], zone: "UTC", env, now: utc("2026-11-25T02:00:00Z") });
  assert.deepEqual([again.status, again.replaced.suspended], ["active", true]);
  // Fuera de la ocurrencia, off también suspende.
  assert.equal((await deactivateAutonomy({ env, now: utc("2026-11-25T12:00:00Z") })).status, "suspended");
  assert.equal((await autonomyWindow({ env, now: utc("2026-11-26T02:00:00Z") })).state, "suspended");
});
