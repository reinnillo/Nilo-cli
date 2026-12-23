import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { STATUSLINE_REFRESH_SECONDS } from "#agents/hooks";
import { paintStatusline, renderStatusline } from "#agents/statusline";
import { clip } from "#core/terminal";
import { trackSubagent } from "#runtime/live-subagents";
import { safeSessionName } from "#core/session-key";

const STATE = {
  roles: ["architect"], placement: { initiative: "creacion-componente-btnSubmint", phase: "P-000", block: "B-009", unit: "U-000" },
  step: "Delegar al architect la propuesta de la validación integrada del componente",
  context: { pct: 7, window: 1_000_000 }, session_tokens: 1_200_000, subagent_tokens: 340_000, cache_pct: 94,
  five_hour_pct: 23, seven_day_pct: 41,
};

const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

test("para un estado fijo, las dos líneas son exactamente las esperadas, sin color y con color", () => {
  const plain = renderStatusline(STATE, { color: false });
  assert.equal(plain, "Nilo {architect} • creacion-componente-btnSubmint → P-000/B-009/U-000 · Delegar al architect la propuesta de la validación integrada del componente\n"
    + "ctx ▓░░░░░░░░░ 7% de 1M · sesión 1.2M tok (sub 340k) · caché 94% · 5h 23% · 7d 41%");
  const colored = renderStatusline(STATE, { color: true });
  assert.notEqual(colored, plain);
  assert.equal(strip(colored), plain, "el color no cambia el texto");
  assert.match(colored, /\x1b\[1;36mNilo\x1b\[0m/, "Nilo en color de marca");
  assert.match(colored, /\x1b\[32m▓░░░░░░░░░\x1b\[0m/, "lejos de la compactación la barra es verde");
  assert.match(colored, /\x1b\[2mP-000\/B-009\/\x1b\[0m\x1b\[1mU-000\x1b\[0m/, "la ruta atenuada y la unit resaltada");
  // C1 (15.0.0): sin umbral de relevo, la barra es la ventana entera y el color avisa de la compactación.
  assert.match(renderStatusline({ ...STATE, context: { pct: 30, window: 1_000_000 } }), /\x1b\[32m▓▓▓░░░░░░░\x1b\[0m 30%/);
  assert.match(renderStatusline({ ...STATE, context: { pct: 60, window: 1_000_000 } }), /\x1b\[33m▓▓▓▓▓▓░░░░\x1b\[0m 60%/);
  assert.match(renderStatusline({ ...STATE, context: { pct: 85, window: 1_000_000 } }), /\x1b\[31m▓▓▓▓▓▓▓▓▓░\x1b\[0m 85%/);
  // Los límites en rojo a partir del 80 %.
  assert.match(renderStatusline({ ...STATE, five_hour_pct: 80, seven_day_pct: 79 }), /5h \x1b\[31m80%\x1b\[0m · 7d 79%/);
  // El color de un rol es estable, sale de su nombre.
  const colorOf = (roles, role) => renderStatusline({ ...STATE, roles }).match(new RegExp(`(\\x1b\\[[0-9;]*m)${role}`))[1];
  assert.equal(colorOf(["developer", "auditor"], "developer"), colorOf(["auditor", "developer"], "developer"));
});

test("varios subagentes se agrupan por rol y, con COLUMNS estrecho, se compactan y el paso se recorta en una palabra", () => {
  const roles = ["architect", "developer", "developer"];
  assert.match(renderStatusline({ ...STATE, roles }, { color: false }), /^Nilo \{architect, developer×2\} • /);
  const narrow = renderStatusline({ ...STATE, roles }, { color: false, columns: 60 }).split("\n");
  // Ni compactando cabe la ruta: la línea se recorta en una palabra, y el paso no va.
  assert.equal(narrow[0], "Nilo {architect +2} • creacion-componente-btnSubmint →…");
  assert.ok(narrow.every((line) => line.length <= 60), narrow.join("\n"));
  const wider = renderStatusline({ ...STATE, roles }, { color: false, columns: 130 }).split("\n")[0];
  assert.match(wider, /^Nilo \{architect, developer×2\} • .* · Delegar al architect la propuesta de la…$/, "el paso se recorta en frontera de palabra, con …");
  assert.ok(wider.length <= 130);
  // Con color, el recorte sale igual y no parte ningún código.
  assert.equal(strip(renderStatusline({ ...STATE, roles }, { color: true, columns: 60 }).split("\n")[0]), narrow[0]);
  assert.equal(clip("uno dos tres", 8), "uno dos…", "el corte entre dos palabras conserva la última entera");
  assert.equal(clip("uno dos tres", 7), "uno…");
  assert.equal(clip("corto", 60), "corto");
});

test("sin rate_limits ni prompt_cache esos campos no aparecen, y un dato que no llega nunca se inventa", () => {
  const { cache_pct, five_hour_pct, seven_day_pct, ...rest } = STATE;
  const line = renderStatusline(rest, { color: false }).split("\n")[1];
  assert.equal(line, "ctx ▓░░░░░░░░░ 7% de 1M · sesión 1.2M tok (sub 340k)");
  assert.equal(renderStatusline({}, { color: false }), "Nilo {orchestrator}\nctx sin medir");
});

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-statusline-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Statusline" }));
  return { parent, root: await resolveProject(created) };
}

test("la statusline pinta los subagentes vivos, lo que dejó el hook y lo consumido del transcript", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const session = "sesion-sl";
  await mkdir(join(root, ".Nilo", "runtime", "context"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "context", `hook-${safeSessionName(session)}.json`), JSON.stringify({ unit: "btn/U-000", step: "Implementar el botón",
    placement: { initiative: "btn", phase: "P-000", block: "B-000", unit: "U-000" }, actor_role: "developer" }));
  const transcript = join(parent, "sesion.jsonl");
  await writeFile(transcript, `${JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 3500 } } })}\n`);
  const input = { session_id: session, transcript_path: transcript, model: { id: "claude-opus-5-5" },
    context_window: { context_window_size: 200_000, current_usage: { input_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    prompt_cache: { hit_ratio: 0.5 }, rate_limits: { five_hour: { used_percentage: 12.4 }, seven_day: { used_percentage: 85 } } };

  const alone = await paintStatusline({ root, input, env: { NO_COLOR: "1" } });
  assert.equal(alone, "Nilo {developer} • btn → P-000/B-000/U-000 · Implementar el botón\n"
    + "ctx ▓▓▓░░░░░░░ 25% de 200k · sesión 5k tok · caché 50% · 5h 12% · 7d 85%");
  for (const [agent_id, agent_type] of [["a1", "nilo-architect"], ["a2", "nilo-developer"], ["a3", "nilo-developer"]]) {
    await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: session, cwd: root, agent_id, agent_type } });
  }
  assert.match(await paintStatusline({ root, input, env: { NO_COLOR: "1" } }), /^Nilo \{architect, developer×2\} • btn/);
  assert.match(await paintStatusline({ root, input, env: { NO_COLOR: "1", COLUMNS: "40" } }), /^Nilo \{architect \+2\} • btn/);
});

test("la plantilla no traduce nada: importa el módulo del CLI, y la integración repinta cada pocos segundos", async (t) => {
  const template = await readFile(new URL("../templates/nilo/claude-statusline.mjs", import.meta.url), "utf8");
  for (const own of ["context_window", "current_usage", "rate_limits", "prompt_cache", "compactTokens", "hook-"]) {
    assert.equal(template.includes(own), false, `la plantilla contiene ${own}`);
  }
  assert.match(template, /src\/agents\/statusline\.mjs/);
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const settings = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  assert.equal(settings.statusLine.refreshInterval, STATUSLINE_REFRESH_SECONDS);
  assert.equal(STATUSLINE_REFRESH_SECONDS, 5);
});
