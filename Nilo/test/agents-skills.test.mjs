import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { initializeKnowledge } from "#knowledge/knowledge";
import { addWorkItem, getWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { agentRuntimeDoctor, createDelegation, delegationLaunchContract, roleMatrixDoctor, startAgentSession, syncClaudeSubagentProfiles } from "#agents/agents";
import { completeDelegation } from "#agents/delegation-store";
import { PROVIDER_IDS, SUBAGENT_MARKER, subagentGuardLine } from "#agents/roles";
import { syncClaudeAdapter } from "#knowledge/knowledge";
import { approveSkill, installSkill, listSkills, registerSkill, requestSkill, skillDoctor } from "#agents/capabilities";
import { validateProject } from "#validation/validate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-agents-skills-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name }));
  return { parent, root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function work(root, id, writeSet = ["src/**"], risk = "medium", assignedRole = null, dependsOn = []) {
  return addAuthorizedWorkItem({ project: root, id, goal: `Completar resultado verificable para ${id}`,
    risk, readSet: ["src/**"], writeSet, acceptance: ["Resultado aceptado"], tests: ["node --test"], assignedRole, dependsOn });
}

test("toda sesión inicia como orchestrator y no finge subagentes", async (t) => {
  const data = await fixture("session"); t.after(data.cleanup);
  await work(data.root, "WORK-001");
  const session = await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-001", withoutSubagents: true });
  assert.equal(session.default_role, "orchestrator");
  assert.match(session.acknowledgement, /HARNESS-READY .*role=orchestrator/);
  await assert.rejects(createDelegation({ project: data.root, sessionId: "chat-001", id: "WORK-001",
    role: "developer", agentId: "dev-01", objective: "Implementar el cambio solicitado", mode: "background" }),
  /DELEGATION-BLOCKED provider=claude capability=subagents/);
});

test("supports_subagents se deriva del proveedor y --without-subagents lo niega", async (t) => {
  const data = await fixture("session-capability"); t.after(data.cleanup);
  const start = (sessionId, provider, flags = {}) => startAgentSession({ project: data.root, provider, sessionId, ...flags });
  assert.equal((await start("cap-claude", "claude")).supports_subagents, true, "claude tiene Agent");
  assert.equal((await start("cap-codex", "codex")).supports_subagents, true, "codex tiene spawn_agent");
  assert.equal((await start("cap-generic", "generic")).supports_subagents, false, "generic no tiene lanzador");
  assert.equal((await start("cap-generic-flag", "generic", { supportsSubagents: true })).supports_subagents, true);
  for (const provider of ["claude", "codex", "generic"]) {
    assert.equal((await start(`cap-without-${provider}`, provider, { withoutSubagents: true })).supports_subagents, false, provider);
  }
  await assert.rejects(start("cap-both", "claude", { supportsSubagents: true, withoutSubagents: true }),
    /no puede mezclar supports-subagents y without-subagents/);
  assert.match(await readFile(join(data.root, "CLAUDE.md"), "utf8"), /--without-subagents/);
});

test("un proveedor sin perfil se declara al abrir la sesión y al delegar, con los ids que sí tienen lanzador (#61)", async (t) => {
  const data = await fixture("session-provider"); t.after(data.cleanup);
  await work(data.root, "WORK-001");
  const start = (sessionId, provider) => startAgentSession({ project: data.root, provider, sessionId });
  const codes = (session) => session.blockers.map((entry) => entry.code);
  for (const provider of ["claude-code", "gemini", "mi-runtime"]) {
    const session = await start(`sin-perfil-${provider}`, provider);
    assert.equal(session.supports_subagents, false);
    const blocker = session.blockers.find((entry) => entry.code === "PROVIDER-WITHOUT-PROFILE");
    assert.ok(blocker, `${provider} abre la sesión sin avisar`);
    for (const known of PROVIDER_IDS) assert.match(blocker.detail, new RegExp(`\\b${known}\\b`));
    assert.match(blocker.detail, new RegExp(`provider=${provider}`));
    assert.match(blocker.detail, /subagentes/);
    assert.match(blocker.detail, /modelo/);
    assert.match(blocker.command, /^nilo session:start --provider claude\|codex /);
  }
  for (const provider of [...PROVIDER_IDS, "generic"]) {
    assert.ok(!codes(await start(`con-perfil-${provider}`, provider)).includes("PROVIDER-WITHOUT-PROFILE"), provider);
  }
  const error = await createDelegation({ project: data.root, sessionId: "sin-perfil-claude-code", id: "WORK-001", role: "developer",
    agentId: "dev-sin-perfil", objective: "Implementar el cambio solicitado" }).catch((failure) => failure);
  assert.match(error.message, /DELEGATION-BLOCKED provider=claude-code/);
  // Una sola alternativa con los ids que existen: el error no elige uno por parecido.
  assert.ok(error.message.includes(`\`nilo session:start --provider ${PROVIDER_IDS.join("|")} --work-item-id WORK-001\``), error.message);
});

test("orchestrator registra una delegación real y su resultado", async (t) => {
  const data = await fixture("delegation"); t.after(data.cleanup);
  await work(data.root, "WORK-001");
  await startAgentSession({ project: data.root, provider: "codex", sessionId: "chat-002", supportsSubagents: true });
  const delegation = await createDelegation({ project: data.root, sessionId: "chat-002", id: "WORK-001",
    role: "developer", agentId: "frontend-01", objective: "Implementar el contrato visual aprobado",
    skillDecision: { mode: "none", reason: "El contrato no necesita una capability adicional." } });
  assert.equal(delegation.status, "DISPATCHED");
  const completed = await completeDelegation({ project: data.root, delegationId: delegation.delegation_id,
    outcome: "COMPLETED", evidence: ["tests PASS"] });
  assert.equal(completed.status, "COMPLETED");
  assert.equal((await agentRuntimeDoctor(data.root)).ok, true);
});

test("delegation:add registra el modelo del perfil y rechaza el que lo contradice", async (t) => {
  const data = await fixture("delegation-model"); t.after(data.cleanup);
  await work(data.root, "WORK-002");
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-003", supportsSubagents: true });
  const base = { project: data.root, sessionId: "chat-003", id: "WORK-002", role: "developer",
    objective: "Implementar el candidato declarado por la unit",
    skillDecision: { mode: "none", reason: "El candidato no necesita una capability adicional." } };

  // Sin --model se registra el del perfil, no el que elija el proveedor.
  const implicit = await createDelegation({ ...base, agentId: "dev-implicit" });
  assert.equal(implicit.model, "haiku");
  assert.equal(implicit.thinking, "medium");
  assert.equal(implicit.role_profile.model, "haiku");
  assert.equal(implicit.role_profile.thinking, "medium");
  assert.equal(implicit.role_profile.model_policy, "profile-binding");

  // Repetir el del perfil es coherente y se acepta.
  const explicit = await createDelegation({ ...base, agentId: "dev-explicit", model: "haiku" });
  assert.equal(explicit.model, "haiku");

  // Contradecirlo se rechaza con un código estable, aunque el modelo exista
  // para otro rol de la misma matriz.
  await assert.rejects(createDelegation({ ...base, agentId: "dev-opus", model: "opus" }),
    /DELEGATION-MODEL-MISMATCH provider=claude role=developer requested=opus profile=haiku/);
  await assert.rejects(createDelegation({ ...base, agentId: "dev-foreign", model: "gpt-5.6-luna" }),
    /DELEGATION-MODEL-MISMATCH provider=claude role=developer requested=gpt-5\.6-luna profile=haiku/);

  // Un proveedor sin mapeo no tiene modelo declarado contra el que comprobar:
  // tampoco puede aceptarse uno arbitrario.
  await startAgentSession({ project: data.root, provider: "generic", sessionId: "chat-004", supportsSubagents: true });
  const generic = await createDelegation({ ...base, sessionId: "chat-004", agentId: "dev-generic" });
  assert.equal(generic.model, null);
  assert.equal(generic.role_profile.model_policy, "no-provider-mapping");
  assert.equal(generic.role_profile.reasoning_tier, "execution");
  await assert.rejects(createDelegation({ ...base, sessionId: "chat-004", agentId: "dev-generic-model", model: "haiku" }),
    /DELEGATION-MODEL-MISMATCH provider=generic role=developer requested=haiku profile=none reason=no-provider-mapping/);
  assert.equal((await agentRuntimeDoctor(data.root)).ok, true);
});

test("delegation:add entrega al launcher el override exacto y no permite herencia", async (t) => {
  const data = await fixture("delegation-launch-contract"); t.after(data.cleanup);
  await work(data.root, "WORK-003");
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-005", supportsSubagents: true });
  const delegation = await createDelegation({ project: data.root, sessionId: "chat-005", id: "WORK-003",
    role: "planner", agentId: "plan-explicit", objective: "Preparar el plan ejecutable de esta iniciativa.",
    skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.deepEqual(delegation.launch_contract, {
    required_model: "opus", required_thinking: "medium", thinking_policy: "advisory", default_model_forbidden: true,
    on_unavailable: "DELEGATION-MODEL-PROFILE-BLOCKED", launcher: "Agent", native_profile: null,
    arguments: { subagent_type: "general-purpose", model: "opus" },
    instruction: "Lanza Agent con el argumento model exacto; no omitas model ni dependas del modelo heredado. required_thinking es advisory en Agent genérico: aplícalo sólo si el runtime lo expone y no bloquees la delegación por esa capacidad. Bloquea si no puede aplicar el modelo requerido.",
    prompt: delegation.launch_prompt,
  });
  assert.deepEqual(delegationLaunchContract({ provider: "codex", model: "gpt-5.6-sol", thinking: "high" }), {
    required_model: "gpt-5.6-sol", required_thinking: "high", thinking_policy: "required", default_model_forbidden: true,
    on_unavailable: "DELEGATION-MODEL-PROFILE-BLOCKED", launcher: "spawn_agent",
    arguments: { model: "gpt-5.6-sol", reasoning_effort: "high" },
    instruction: "Lanza spawn_agent con model y reasoning_effort exactos; no omitas ninguno ni dependas de los valores heredados.",
  });
});

test("launch_prompt le dice al subagente qué rol es, qué prompt leer y cómo pedir su contexto", async (t) => {
  const data = await fixture("delegation-launch-prompt"); t.after(data.cleanup);
  await work(data.root, "WORK-001");
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-prompt", supportsSubagents: true });
  const developer = await createDelegation({ project: data.root, sessionId: "chat-prompt", id: "WORK-001", role: "developer",
    agentId: "dev-prompt", objective: "Implementar el cambio solicitado", skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.ok(developer.launch_prompt.startsWith("Eres el developer de la unit WORK-001"), developer.launch_prompt);
  assert.ok(developer.launch_prompt.startsWith(SUBAGENT_MARKER.replace("<rol>", "developer")), "la misma marca que el adaptador");
  assert.match(developer.launch_prompt, /\.Nilo\/prompts\/developer\.md/);
  assert.match(developer.launch_prompt, /nilo brief --role developer --id WORK-001/);
  assert.match(developer.launch_prompt, /Implementar el cambio solicitado\./);
  assert.match(developer.launch_prompt, /No ejecutes session:start ni delegues/);
  assert.equal(developer.launch_contract.prompt, developer.launch_prompt);

  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-plan", supportsSubagents: true, planningContext: "INIT-PROMPT" });
  const planner = await createDelegation({ project: data.root, sessionId: "chat-plan", planningContext: "INIT-PROMPT", role: "planner",
    agentId: "plan-prompt", objective: "Preparar el plan de la iniciativa", skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.ok(planner.launch_prompt.startsWith("Eres el planner de la unit del planning-context INIT-PROMPT"), planner.launch_prompt);
  assert.match(planner.launch_prompt, /\.Nilo\/prompts\/planner\.md/);
  assert.doesNotMatch(planner.launch_prompt, /nilo brief/);
  assert.doesNotMatch(planner.launch_prompt, /nilo claim/);
});

test("el launch_prompt de una unit trae el claim del subagente con su agent_id y su identidad de registro (#61)", async (t) => {
  const data = await fixture("delegation-launch-claim"); t.after(data.cleanup);
  await work(data.root, "WORK-001");
  await addAuthorizedWorkItem({ project: data.root, id: "SEC-001", goal: "Probar de forma segura el webhook de pagos",
    risk: "l5", readSet: ["src/**"], writeSet: [], acceptance: ["Prueba segura queda documentada"], tests: ["node --test"],
    securityMode: "active", securityPhase: "discovery", securitySurfaces: ["webhooks"],
    rollback: "Detener fixture local y eliminar datos sinteticos", safeTest: "node --test" });
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-claim", supportsSubagents: true });
  const skillDecision = { mode: "none", reason: "No requiere capability adicional." };
  const delegate = (id, role, agentId) => createDelegation({ project: data.root, sessionId: "chat-claim", id, role, agentId,
    objective: "Trabajar la unit delegada", skillDecision });
  for (const [role, agentId] of [["developer", "dev-claim"], ["auditor", "aud-claim"], ["debugger", "dbg-claim"]]) {
    const delegation = await delegate("WORK-001", role, agentId);
    assert.ok(delegation.launch_prompt.includes(`\`nilo claim --id WORK-001 --owner ${agentId} --role ${role}\``), delegation.launch_prompt);
    assert.ok(delegation.launch_prompt.includes(`--agent-id ${agentId} --delegation-id ${delegation.delegation_id}`), delegation.launch_prompt);
    assert.ok(delegation.launch_prompt.indexOf("nilo claim") < delegation.launch_prompt.indexOf("nilo brief"), "primero el claim, después el brief");
  }
  const red = await delegate("SEC-001", "security-adversary", "red-claim");
  assert.ok(red.launch_prompt.includes("`nilo claim --id SEC-001 --owner red-claim --role security-adversary --security-authorization PATH`"), red.launch_prompt);

  // El claim que trae, tal cual, es el que `claim` acepta en el estado del rol.
  const developer = await delegate("WORK-001", "developer", "dev-run");
  const [, command] = developer.launch_prompt.match(/`(nilo claim [^`]+)`/);
  const flags = Object.fromEntries([...command.matchAll(/--(\S+) (\S+)/g)].map((match) => [match[1], match[2]]));
  const claim = await claimWorkItem({ project: data.root, id: flags.id, owner: flags.owner, role: flags.role });
  assert.equal(claim.owner, "dev-run");
});

test("los perfiles Claude son opt-in y fijan el modelo por rol", async (t) => {
  const data = await fixture("claude-native-profiles"); t.after(data.cleanup);
  await work(data.root, "WORK-004");
  const profileDirectory = join(data.root, ".claude", "agents");
  await assert.rejects(readFile(join(profileDirectory, "nilo-planner.md")));
  const synced = await syncClaudeSubagentProfiles({ project: data.root });
  assert.equal(synced.policy, "explicit-sync-only");
  const planner = await readFile(join(profileDirectory, "nilo-planner.md"), "utf8");
  assert.match(planner, /name: nilo-planner/);
  assert.match(planner, /model: opus/);
  assert.match(planner, /effort: medium/);
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "chat-006", supportsSubagents: true });
  const delegation = await createDelegation({ project: data.root, sessionId: "chat-006", id: "WORK-004", role: "planner",
    agentId: "profile-planner", objective: "Crear unidades ejecutables para el trabajo solicitado.",
    skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.deepEqual(delegation.launch_contract.arguments, { subagent_type: "nilo-planner" });
  assert.equal(delegation.launch_contract.native_profile, "nilo-planner");
  assert.equal(delegation.launch_contract.thinking_policy, "required");
  await writeFile(join(profileDirectory, "nilo-planner.md"), "drift\n");
  await assert.rejects(syncClaudeSubagentProfiles({ project: data.root, target: profileDirectory }), /NILO-SUBAGENT-PROFILE-CONFLICT/);
});

test("las delegaciones rutinarias Codex de developer y auditor usan Luna", async (t) => {
  const data = await fixture("codex-routine-routing"); t.after(data.cleanup);
  await work(data.root, "WORK-CODEX-ROUTINE");
  await startAgentSession({ project: data.root, provider: "codex", sessionId: "chat-codex-routine", supportsSubagents: true });

  for (const role of ["developer", "auditor"]) {
    const delegation = await createDelegation({ project: data.root, sessionId: "chat-codex-routine",
      id: "WORK-CODEX-ROUTINE", role, agentId: `routine-${role}`, mode: "sequential",
      objective: `Comprobar el perfil rutinario de ${role}.`,
      skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
    assert.equal(delegation.model, "gpt-5.6-luna", role);
    assert.equal(delegation.thinking, "medium", role);
    assert.equal(delegation.role_profile.escalation_category, undefined, role);
  }
});

test("product-designer y developer son roles gobernados", async (t) => {
  const data = await fixture("design-roles"); t.after(data.cleanup);
  await work(data.root, "DESIGN-001", [".Nilo/docs/**"], "docs", "product-designer");
  await assert.rejects(claimWorkItem({ project: data.root, id: "DESIGN-001", owner: "dev-01", role: "developer", ttlSeconds: 60 }), /requiere rol product-designer/);
  await claimWorkItem({ project: data.root, id: "DESIGN-001", owner: "designer-01", role: "product-designer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "DESIGN-001", role: "product-designer", outcome: "COMPLETED",
    runId: "design-run", agentId: "designer-01", evidence: ["Contrato UI/UX"] });
  // Riesgo `docs` no pasa por auditoría: la entrega lleva la unit a DONE.
  assert.equal((await getWorkItem(data.root, "DESIGN-001")).item.status, "DONE");

  // La unit de interfaz ya no tiene rol propio: lo que cambia entre interfaz y
  // servidor es el write-set, y eso lo declara la unit, no la matriz.
  await work(data.root, "FRONTEND-001", ["src/ui/**"], "high", "developer");
  await assert.rejects(claimWorkItem({ project: data.root, id: "FRONTEND-001", owner: "x", role: "product-designer", ttlSeconds: 60 }), /requiere rol developer/);
  const frontend = await claimWorkItem({ project: data.root, id: "FRONTEND-001", owner: "frontend-01", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "FRONTEND-001", role: "developer", outcome: "COMPLETED",
    runId: "frontend-run", agentId: "frontend-01", evidence: ["visual and a11y PASS"] });
  assert.equal((await getWorkItem(data.root, "FRONTEND-001")).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: data.root, id: "FRONTEND-001", claimId: frontend.claim_id, owner: "frontend-01" });
});

test("skills exige inventario, revisión, aprobación, instalación sin overwrite y detecta drift", async (t) => {
  const data = await fixture("skills"); t.after(data.cleanup);
  // `.Nilo/capabilities/**` es gobierno: la unit tiene que declararlo.
  await work(data.root, "SKILL-001", [".Nilo/capabilities/**"], "critical");
  const request = await requestSkill({ project: data.root, id: "ui-review", need: "Auditar accesibilidad y consistencia visual",
    provider: "codex", workItemId: "SKILL-001" });
  assert.equal(request.status, "MISSING_CAPABILITY");
  const source = join(data.parent, "candidate-skill");
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "# UI review\nInspecciona fixtures locales y reporta hallazgos.\n");
  const proposal = await registerSkill({ project: data.root, id: "ui-review", source, version: "1.0.0",
    provider: "codex", scope: "PROJECT", permissions: ["filesystem:read"] });
  assert.equal(proposal.status, "PROPOSED");
  await assert.rejects(installSkill({ project: data.root, id: "ui-review", target: join(data.parent, "provider", "ui-review"), apply: true }), /no aprobada/);
  await approveSkill({ project: data.root, id: "ui-review", approvedBy: "owner", apply: true });
  assert.equal((await listSkills(data.root)).length, 1);
  const target = join(data.parent, "provider", "ui-review");
  const receipt = await installSkill({ project: data.root, id: "ui-review", target, apply: true });
  assert.equal(receipt.canonical_authority, "harness");
  assert.equal((await skillDoctor(data.root)).ok, true);
  await writeFile(join(target, "SKILL.md"), "drift\n");
  assert.equal((await skillDoctor(data.root)).ok, false);
});

test("el adaptador es del orchestrator y un subagente lanzado lo ignora", async (t) => {
  const data = await fixture("orchestrator-identity"); t.after(data.cleanup);
  const guard = subagentGuardLine();
  assert.ok(guard.includes(`\`${SUBAGENT_MARKER}\``), "la línea nombra la marca que emite la delegación");
  const global = join(data.parent, "global", "CLAUDE.md");
  await syncClaudeAdapter({ project: data.root, target: global, dynamic: true });
  for (const path of [join(data.root, "CLAUDE.md"), join(data.root, "AGENTS.md"), global]) {
    const content = await readFile(path, "utf8");
    assert.equal(content.split("\n\n")[1], guard, `${path} abre con la línea de neutralización`);
    assert.match(content, /Eres el `orchestrator` de esta sesión, de principio a fin/);
    assert.doesNotMatch(content, /Empiezas como|Empieza siempre como|Rol inicial/);
  }
  assert.doesNotMatch(await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8"), /rol inicial/);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

test("delegar no se consulta y al propietario se le informa lo justo", async (t) => {
  const data = await fixture("owner-report"); t.after(data.cleanup);
  const prompt = await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8");
  assert.match(prompt, /Delegar con `Agent`\/`spawn_agent` es tu trabajo, no una decisión del propietario: nunca pidas permiso/);
  assert.match(prompt, /qué unit, a quién delegaste y el\s+resultado o el bloqueo real; sin comandos, códigos ni mecánica de Nilo/);
  assert.match(await readFile(join(data.root, "CLAUDE.md"), "utf8"), /## Decisiones del propietario[^#]*Delegar\s+no se consulta/);
  const guide = await readFile(join(data.root, ".Nilo", "guides", "delegation-launch.md"), "utf8");
  assert.match(guide, /`DELEGATION-BLOCKED` en una línea; no simules la delegación ni lo conviertas\s+en una pregunta al propietario/);
});

test("instalación 1.8 crea contratos de agentes y skills válidos", async (t) => {
  const data = await fixture("install-180"); t.after(data.cleanup);
  const config = JSON.parse(await readFile(join(data.root, ".Nilo", "config.json"), "utf8"));
  assert.equal(config.agent_runtime.default_role, "orchestrator");
  assert.equal(config.skills.canonical_authority, "harness-only");
  assert.equal(await readFile(join(data.root, "AGENTS.md"), "utf8"), await readFile(join(data.root, "CLAUDE.md"), "utf8"));
  assert.match(await readFile(join(data.root, "AGENTS.md"), "utf8"), /DELEGATION-BLOCKED/);
  const report = await validateProject(data.root);
  assert.equal(report.ok, true, report.errors.join("\n"));
});

// E2 (12.0.0): un orchestrator sin nada que hacer en un ecosistema espera las respuestas sin que nadie lo avise.
test("el orchestrator y la guía de peticiones esperan con request:wait, en segundo plano en Claude Code y con plazo y rearme en Codex", async (t) => {
  const data = await fixture("espera"); t.after(data.cleanup);
  const prompt = await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8");
  assert.match(prompt, /Sin nada que hacer en un ecosistema, no esperes a que te avisen:\s+arma `nilo request:wait` \(Claude Code en segundo plano; Codex en primer plano con plazo, y rearma\)/);
  const guide = await readFile(join(data.root, ".Nilo", "guides", "ecosystem-requests.md"), "utf8");
  assert.match(guide, /`nilo request:wait` vuelve `READY`/);
  assert.match(guide, /En Claude Code, lánzalo en segundo plano \(`run_in_background`\)/);
  assert.match(guide, /En Codex, en primer plano con un plazo[^.]*; si vuelve `TIMEOUT`, lánzalo otra vez/);
});

// P3 (12.0.0): todo lo que se necesita del propietario se pregunta con la herramienta de opción múltiple
// de cada proveedor y sin tecnicismos, no sólo el Human-Gate.
test("las instrucciones de todos los roles y proveedores dicen que al propietario se le pregunta con opción múltiple y sin tecnicismos", async (t) => {
  const data = await fixture("preguntas"); t.after(data.cleanup);
  for (const adapter of ["CLAUDE.md", "AGENTS.md"]) {
    const text = await readFile(join(data.root, adapter), "utf8");
    assert.match(text, /autorizar un commit, push o deploy, un dato\) va con la herramienta de\s+opción múltiple \(Claude Code: AskUserQuestion; Codex: request_user_input\) y en palabras de todos los días/, adapter);
    assert.match(text, /numerado sólo si no tienes esa herramienta/, adapter);
  }
  const orchestrator = await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8");
  assert.match(orchestrator, /herramienta de opción múltiple de tu proveedor \(Claude Code: AskUserQuestion; Codex: request_user_input\)/);
  assert.match(orchestrator, /autorizar un commit, un push o un deploy, un dato— también se pregunta con esa herramienta y en palabras de todos los días/);
  const planner = await readFile(join(data.root, ".Nilo", "prompts", "planner.md"), "utf8");
  assert.match(planner, /En palabras de todos los días, sin comandos, rutas, ficheros, ids ni códigos/);
  const guide = await readFile(join(data.root, ".Nilo", "guides", "human-gate.md"), "utf8");
  assert.match(guide, /En Codex,\s+request_user_input con el lote tal cual \(hasta 3, con `id` e `isOther`\)/);
  assert.match(guide, /Sólo si la herramienta no está,\s+presenta las preguntas numeradas/);
});
