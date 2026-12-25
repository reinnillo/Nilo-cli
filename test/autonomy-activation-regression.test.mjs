import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeJsonAtomic } from "#core/json";
import { machinePaths } from "#autonomy/machine";
import { activateAutonomy, projectAutonomy } from "#autonomy/activation";

async function environment(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo activation regression "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { NILO_HOME: join(directory, "home") };
}

test("el horario diario retirado se rechaza indicando la lista", async (t) => {
  const env = await environment(t);
  await assert.rejects(activateAutonomy({ daily: ["01:00", "09:00"], zone: "UTC", env }),
    /AUTONOMY-SCHEDULE-RETIRED:.*--initiatives/);
});

test("las fechas retiradas se rechazan indicando la lista", async (t) => {
  const env = await environment(t);
  await assert.rejects(activateAutonomy({ positionals: ["2099-01-01", "01:00", "2099-01-01", "09:00"], zone: "UTC", env }),
    /AUTONOMY-SCHEDULE-RETIRED:.*--initiatives/);
});

test("un registro anterior no enciende la autonomía", async (t) => {
  const env = await environment(t);
  await writeJsonAtomic(join(machinePaths(env).home, "autonomy-window.json"), { schema_version: "2.0.0", kind: "daily", start: "01:00", end: "09:00", zone: "UTC" });
  const state = await projectAutonomy(".", { env });
  assert.equal(state.active, false);
});
