import "./support/agents-in-english.mjs";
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
import { syncAgentIntegration } from "#agents/hooks";
import { recordDeveloperRound } from "#execution/code-run";
import { DELEGATE_ROLE_IDS } from "#agents/roles";
import { roleBrief } from "#agents/briefs";
import { writeMemory } from "#knowledge/memory";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import "./support/without-agents.mjs";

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
  // Lo que toda sesión carga: CLAUDE.md/AGENTS.md. X2 exige menos de 2 KB (medía 8109 en 5.11.0).
  adapter: { max: 2_047, reason: "X2: el adaptador raíz queda por debajo de 2 KB; mide 1607; ~1900 en 21.0.0 con el diagnóstico de entorno cuando el ejecutor falla antes del comando (C4)" },
  // Adaptador + prompt del rol instalado (núcleo con los bloques de contrato del
  // catálogo; el procedimiento vive en guías bajo demanda desde X2).
  "role:orchestrator": { max: 8_500, reason: "adaptador +orchestrator.md instalado tras X2: 6086 (21412 al abrir 5.13.0); ~6220 en 5.14.5 con la identidad y la regla de delegar; 6337 en 5.20.0 con los ids de --provider y quién reclama un rol delegado (#61); 6940 en 12.0.0 con la regla del adaptador de preguntar al propietario con opción múltiple y sin tecnicismos (P3) y la espera con request:wait (E2); 7224 en 20.0.0 al absorber la planificación del planner retirado, con su contrato y sus prohibiciones en el catálogo (la pieza del planner, de 8600, sale); 7555 en 21.0.0 con el diagnóstico de entorno del adaptador cuando el ejecutor falla antes del comando (C4); 7798 en 21.2.0 con la marca del agente externo en la guarda del adaptador (E3) y la regla de encargar una tarea a otro proveedor con el permiso de la initiative (D1); 7976 en 22.7.0 con la regla de preguntar la propuesta de autonomía y correr el comando de la respuesta (P1); 8164 en 22.8.0 con la regla de que el contrato de arquitectura de una app manda sobre la tarea, citando work:add y el check del bloque que la hacen cumplir (D1); 8310 en 1.4.1 con que el objetivo de una delegación dice qué lograr y no cómo (DL1), y 8429 con enseñar al propietario las partes y su orden antes del árbol (PL1)" },
  "role:auditor": { max: 4_900, reason: "adaptador + auditor.md instalado tras X2: 4279 (16459 al abrir 5.13.0); 4644 en 12.0.0 con la regla del adaptador de preguntar al propietario con opción múltiple y sin tecnicismos (P3); 4851 en 1.5.0: la primera regla nombra la auditoría del plan (AU1), que no tiene claim ni diff, y una regla lee la evidencia visual (VI1), compensada acortando el arranque y el bloque; el método está en la guía audit" },
  "role:developer": { max: 7_800, reason: "adaptador + developer.md instalado tras X2: 6423 (13027 al abrir 5.13.0); 6766 en 12.0.0 con la regla del adaptador de preguntar al propietario con opción múltiple y sin tecnicismos (P3); 7531 en 22.8.0 con «Estructura y arquitectura»: el contrato manda sobre la tarea y restar antes de sumar en un archivo grande, cada regla con el check que la hace cumplir (D1); 7744 en 1.8.3 con que la solución la decide quien la escribe y el proceso no (LB1)" },
  "role:debugger": { max: 5_900, reason: "adaptador + debugger.md instalado tras X2: 5679 (12283 al abrir 5.13.0)" },
  "role:hack": { max: 4_800, reason: "adaptador + hack.md instalado tras X2: 4578 (11182 al abrir 5.13.0); 4768 con la frontera explorer/hack (EH1), recortando prosa redundante sin quitar límites" },
  "role:explorer": { max: 4_700, reason: "adaptador + explorer.md: ~4300 en 20.0.0 (E1); 4682 en 1.5.0 con las sondas vivas en una sola línea (EX1, DB1, EX2) y la frontera y el traslado al hack (EH1); el método está en la guía explore, no en el prompt" },
  "role:ui-ux": { max: 5_800, reason: "adaptador + ui-ux.md: 5416 en 14.0.0 (R1), donde el agente UI/UX sustituye al product-designer (3705): diseña e implementa, y el ciclo de código lo remite a developer.md" },
  // Lo que el hook inyecta.
  "next:compact": { max: 1_650, reason: "next compacto con una unit de código en AUDITING (X1) y su guía (X2): 1154; el completo medía 2524. 1349 desde que sin delegación del auditor el paso es delegation:add con sus flags obligatorios y no el claim (#61, 5.20.0). 1572 desde que active lleva placement, initiative_size y actor_role, que la statusline lee de la caché del hook sin recalcular next (SL2, 7.0.0). 1324 en 9.0.0 con in_flight y blocks (S1): crecen con lo que está en curso, no con el árbol, y salen awaiting y active.block_audit" },
  "next:update_available": { max: 120, reason: "el aviso de versión nueva para la sesión del propietario (U3, 1.0.22): versión y comando, ~70 bytes; sólo aparece cuando NILO_HOME/update.json trae una versión posterior" },
  // Salidas compactas de los comandos que más usa un agente (X3).
  "delegation:add:compact": { max: 1_200, reason: "X3 exige bajar al menos un 60% de los 2075 bytes medidos en 5.11.0; mide ~790 con launch_prompt (R2, 5.14.5), que absorbe brief_command, y ~1000 desde que el launch_prompt trae el claim del subagente y su identidad de registro (#61, 5.20.0); ~1060 en 1.4.1 con la precedencia del objetivo sobre el rol (DL1) y la ruta donde va la entrega (RP1); 1174 en 1.8.3, que separa el proceso, del rol, de la solución, de quien la escribe (LB1)" },
  // El brief de cada rol en su momento del ciclo, con la memoria del proyecto (X4; desde 17.0.0 sin índice).
  "brief:developer": { max: 2_870, reason: "prompt de la ronda más esquemas de símbolos: 1613 medidos en 5.13.0; 2033 en 17.0.0 con la memoria del proyecto que cita lo que la unit lee, que sustituye a los esquemas del índice (M4); 2241 en 20.1.0 con las reglas de ejecución comunes a todo subagente (A2); 2609 en 1.8.0 con la de cerrar lo que se abrió para probar (RC3) y la carpeta de la unit (RT1); 2834 en 1.8.3 con para qué es la unit (PQ1) y de quién es la solución (LB1)" },
  "brief:auditor": { max: 1_080, reason: "candidato, checks, aceptación y pruebas relacionadas: 410 medidos en 5.13.0; 775 en 20.1.0 con las reglas de ejecución comunes a todo subagente (A2); 924 en 1.8.0 con la de cerrar lo que se abrió para probar (RC3) y la carpeta de la unit (RT1); 1047 en 1.8.3 con para qué es la unit (PQ1)" },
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
  // CLAUDE.md importa AGENTS.md (I1, 17.0.0): la sesión carga los dos.
  const adapter = await readFile(join(root, "CLAUDE.md"), "utf8") + await readFile(join(root, "AGENTS.md"), "utf8");
  measured.adapter = bytes(adapter);
  for (const role of ["orchestrator", ...DELEGATE_ROLE_IDS]) {
    measured[`role:${role}`] = bytes(adapter) + bytes(await readFile(join(root, ".Nilo", "prompts", `${role}.md`), "utf8"));
  }

  execFileSync(process.execPath, [CLI, "session:hook", "--host", "claude", "--project", root],
    { encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "S-BUDGET" }) });
  // La capacidad la declara el orchestrator (C2, 21.0.0); la delegación preparada actúa tras registrar el id del host.
  nilo(root, ["session:capability", "--session-id", "S-BUDGET", "--state", "reported_available", "--runtime", "claude-code", "--evidence", "Host simulado"]);
  const delegation = nilo(root, ["delegation:add", "--session-id", "S-BUDGET", "--id", UNIT, "--role", "developer",
    "--agent-id", "dev-budget", "--objective", "Implementar la unit de código medida"], { NILO_AGENT: "1" });
  measured["delegation:add:compact"] = bytes(delegation.trim());
  nilo(root, ["delegation:started", "--delegation-id", JSON.parse(delegation).delegation_id, "--session-id", "S-BUDGET", "--runtime-agent-id", "agente-host"]);

  // Los briefs citan la memoria del proyecto (M4, 17.0.0), que sustituye al índice.
  await writeMemory({ project: root, name: "base", description: "base exporta la constante del helper de rutas", body: "src/base.mjs exporta base = 1.", paths: ["src/base.mjs"] });
  const brief = async (role) => (await roleBrief({ project: root, role, id: UNIT })).budget.bytes;
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-budget", role: "developer", ttlSeconds: 900 });
  measured["brief:developer"] = await brief("developer");
  await writeFile(join(root, "src", "feature.mjs"), "export const feature = 1;\n", "utf8");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-budget", claimId: claim.claim_id,
    delegationId: JSON.parse(delegation).delegation_id, response: { summary: "Implementado el helper en src/feature.mjs",
      files_changed: ["src/feature.mjs"], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  measured["brief:auditor"] = await brief("auditor");
  measured["code:run:show:compact"] = bytes(nilo(root, ["code:run:show", "--id", UNIT], { NILO_AGENT: "1" }).trim());
  measured["next:compact"] = bytes(nilo(root, ["next", "--context-tokens", "1000", "--context-limit", "200000"], { NILO_AGENT: "1" }).trim());
  // El aviso de versión nueva (U3, 1.0.22) con un update.json posterior en un NILO_HOME propio.
  const niloHome = join(root, "..", "nilo-home");
  await mkdir(niloHome, { recursive: true });
  await writeFile(join(niloHome, "update.json"), JSON.stringify({ latest: "999.0.0", checked_at: new Date().toISOString() }));
  const notice = JSON.parse(nilo(root, ["next", "--session-id", "S-BUDGET", "--context-tokens", "1000", "--context-limit", "200000"],
    { NILO_AGENT: "1", NILO_HOME: niloHome })).update_available;
  assert.ok(notice, "la sesión del propietario recibe el aviso");
  measured["next:update_available"] = bytes(JSON.stringify({ update_available: notice }));

  await syncAgentIntegration({ project: root, apply: true });
  const hook = (event) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "")));
    child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: "presupuesto" }));
  });
  await hook("SessionStart");
  // Un turno sin cambios de estado llevaba una línea de ~100 bytes desde X1; desde RD4 (1.6.0), nada.
  assert.equal(await hook("UserPromptSubmit"), "", "un turno sin cambios no lleva nada");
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
