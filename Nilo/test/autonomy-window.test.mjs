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
  assert.deepEqual(replaced.replaced, { starts_at: localIso(at("2026-11-22", "22:00")), ends_at: localIso(at("2026-11-23", "07:00")) });
  assert.equal((await autonomyWindow({ env, now })).ends_at, localIso(at("2026-11-22", "18:00")));
  const unattended = { ...env, NILO_UNATTENDED: "wake-1" };
  await assert.rejects(on(unattended, now, "2026-11-22", "08:00", "2026-11-30", "18:00"), /AUTONOMY-UNATTENDED-FORBIDDEN: activar la autonomía/);
  await assert.rejects(deactivateAutonomy({ env: unattended, now }), /AUTONOMY-UNATTENDED-FORBIDDEN: apagar la autonomía/);
  const status = await autonomyStatus({ env, now, platform: "linux" });
  assert.equal(status.window.active, true);
  assert.equal(status.window.remaining_minutes, 360);
  assert.ok(status.window.zone);
});
