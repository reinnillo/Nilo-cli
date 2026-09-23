import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { syncClaudeHooks } from "#agents/hooks";
import { recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { DELEGATE_ROLE_IDS } from "#agents/roles";
import { roleBrief } from "#agents/briefs";
import { buildProjectIndex } from "#knowledge/project-index";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Presupuestos de contexto (X5, 5.13.0).
 *
 * Cada pieza que entra en la ventana de un agente tiene un techo en bytes
 * (≈4 bytes por token). Sin esta prueba el tamaño vuelve a crecer en silencio:
 * nadie añade 2 KB a un prompt a propósito, se añaden de párrafo en párrafo.
 *
 * Esta tabla es la única fuente de los techos. Subir uno exige editarla con el
 * motivo; bajarlo, cuando una versión adelgaza una pieza, también.
 */
const BUDGETS = Object.freeze({
  // Lo que toda sesión carga: CLAUDE.md/AGENTS.md.
  adapter: { max: 8300, reason: "5.11.0 medía 8109 bytes; techo inicial de 5.13.0 antes de adelgazar el adaptador (X2)" },
  // Adaptador + prompt del rol instalado (con los bloques de contrato del
  // catálogo): lo mínimo que tiene cada agente antes de trabajar.
  "role:orchestrator": { max: 21_500, reason: "adaptador + orchestrator.md instalado, medidos al abrir 5.13.0: 21412" },
  "role:auditor": { max: 16_500, reason: "adaptador + auditor.md instalado, medidos al abrir 5.13.0: 16459" },
  "role:developer": { max: 13_100, reason: "adaptador + developer.md instalado, medidos al abrir 5.13.0: 13027" },
  "role:debugger": { max: 12_300, reason: "adaptador + debugger.md instalado, medidos al abrir 5.13.0: 12283" },
  "role:planner": { max: 14_100, reason: "adaptador + planner.md instalado, medidos al abrir 5.13.0: 14031" },
  "role:architect": { max: 11_800, reason: "adaptador + architect.md instalado, medidos al abrir 5.13.0: 11720" },
  "role:security-adversary": { max: 11_200, reason: "adaptador + security-adversary.md instalado, medidos al abrir 5.13.0: 11182" },
  "role:product-designer": { max: 10_400, reason: "adaptador + product-designer.md instalado, medidos al abrir 5.13.0: 10309" },
  "role:skill-curator": { max: 10_700, reason: "adaptador + skill-curator.md instalado, medidos al abrir 5.13.0: 10663" },
  // Lo que el hook inyecta.
  "next:compact": { max: 1_200, reason: "next compacto con una unit de código en AUDITING (X1): 1107; el completo medía 2524" },
  "hook:unchanged": { max: 200, reason: "la línea de un turno sin cambios de estado (X1)" },
  // Salidas compactas de los comandos que más usa un agente (X3).
  "delegation:add:compact": { max: 830, reason: "X3 exige bajar al menos un 60% de los 2075 bytes medidos en 5.11.0; mide 640 con brief_command (X4)" },
  // El brief de cada rol en su momento del ciclo, con el índice construido (X4).
  "brief:developer": { max: 2_000, reason: "prompt de la ronda más esquemas de símbolos: 1613 medidos en 5.13.0" },
  "brief:auditor": { max: 700, reason: "candidato, checks, aceptación y pruebas relacionadas: 410 medidos en 5.13.0" },
  "brief:planner": { max: 700, reason: "posición, units relacionadas y rutas candidatas: 438 medidos en 5.13.0" },
  "brief:architect": { max: 1_100, reason: "stack, contratos externos y módulos afectados: 817 medidos en 5.13.0" },
  "code:run:show:compact": { max: 600, reason: "X3 exige bajar al menos un 70%; una ronda entregada mide 350 compacta" },
});

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const UNIT = "UNIT-PRESUPUESTO";
const CHECK = "La suite termina en verde";
const CODE_UNIT = Object.freeze({
  id: UNIT, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 5 },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["Firma publica estable"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/base.mjs"] },
  acceptance: { checks: [CHECK], test_command: "node --version" },
});

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const nilo = (root, args, env = {}) => execFileSync(process.execPath, [CLI, ...args, "--project", root],
  { encoding: "utf8", env: { ...process.env, NILO_AGENT: "", ...env } });
const bytes = (text) => Buffer.byteLength(text, "utf8");

/** Proyecto sintético con una unit de código ya entregada y esperando auditoría. */
async function proyecto() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-budget-"));
  const created = join(parent, "presupuesto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Presupuesto" }));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: "Unit para medir el contexto de cada agente", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CHECK], tests: ["node --version"],
    kind: "code", codeUnit: CODE_UNIT, assignedRole: "developer" });
  git(root, ["init"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** Mide cada pieza del presupuesto sobre el proyecto sintético. */
async function medir(root) {
  const measured = {};
  const adapter = await readFile(join(root, "CLAUDE.md"), "utf8");
  measured.adapter = bytes(adapter);
  for (const role of ["orchestrator", ...DELEGATE_ROLE_IDS]) {
    measured[`role:${role}`] = bytes(adapter) + bytes(await readFile(join(root, ".Nilo", "prompts", `${role}.md`), "utf8"));
  }

  nilo(root, ["session:start", "--provider", "claude", "--session-id", "S-BUDGET", "--supports-subagents", "--work-item-id", UNIT]);
  const delegation = nilo(root, ["delegation:add", "--session-id", "S-BUDGET", "--id", UNIT, "--role", "developer",
    "--agent-id", "dev-budget", "--objective", "Implementar la unit de código medida", "--skill-decision", "none",
    "--skill-reason", "La unit no necesita capacidades adicionales"], { NILO_AGENT: "1" });
  measured["delegation:add:compact"] = bytes(delegation.trim());

  await buildProjectIndex({ project: root });
  const brief = async (role) => (await roleBrief({ project: root, role, id: UNIT })).budget.bytes;
  measured["brief:planner"] = await brief("planner");
  measured["brief:architect"] = await brief("architect");
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-budget", role: "developer", ttlSeconds: 900 });
  await startCodeRun({ project: root, workItemId: UNIT });
  measured["brief:developer"] = await brief("developer");
  await writeFile(join(root, "src", "feature.mjs"), "export const feature = 1;\n", "utf8");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-budget", claimId: claim.claim_id,
    delegationId: JSON.parse(delegation).delegation_id, response: { summary: "Implementado el helper en src/feature.mjs",
      files_changed: ["src/feature.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  measured["brief:auditor"] = await brief("auditor");
  measured["code:run:show:compact"] = bytes(nilo(root, ["code:run:show", "--id", UNIT], { NILO_AGENT: "1" }).trim());
  measured["next:compact"] = bytes(nilo(root, ["next", "--context-tokens", "1000", "--context-limit", "200000"], { NILO_AGENT: "1" }).trim());

  await syncClaudeHooks({ project: root, apply: true });
  const hook = (event) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout).hookSpecificOutput.additionalContext)));
    child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: "presupuesto" }));
  });
  await hook("SessionStart");
  const unchanged = await hook("UserPromptSubmit");
  assert.match(unchanged, /sin cambios/);
  measured["hook:unchanged"] = bytes(unchanged);
  return measured;
}

test("cada techo del presupuesto declara su motivo", () => {
  for (const [piece, budget] of Object.entries(BUDGETS)) {
    assert.ok(Number.isInteger(budget.max) && budget.max > 0, `${piece} sin techo`);
    assert.ok(typeof budget.reason === "string" && budget.reason.length >= 20, `${piece} sin motivo: subir un techo exige decir por qué`);
  }
});

test("ninguna pieza del contexto de un agente supera su techo", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const measured = await medir(data.root);
  const excesos = [];
  for (const [piece, budget] of Object.entries(BUDGETS)) {
    assert.ok(Number.isInteger(measured[piece]), `${piece} está en la tabla y no se mide`);
    if (measured[piece] > budget.max) excesos.push(`${piece}: ${measured[piece]} bytes > ${budget.max} (${budget.reason})`);
  }
  for (const piece of Object.keys(measured)) assert.ok(BUDGETS[piece], `${piece} se mide y no tiene techo en la tabla`);
  assert.deepEqual(excesos, [], "una pieza creció por encima de su techo: adelgázala o sube el techo en la tabla con su motivo");
});
