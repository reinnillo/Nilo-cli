import { homedir } from "node:os";
import { join } from "node:path";
import { exists, resolveProject } from "#core/paths";
import { compareReleases } from "#core/release-order";
import { RELEASE_LINE, VERSION } from "#core/version";
import { headlines, humanOutput } from "#cli/human-output";
import { AGENT_PROVIDERS, FIRST_REQUEST } from "#install/agent-providers";
import { createGuidedInstall, inspectGuidedRequirements, installAgentCli, installGuidedCli } from "#install/guided";
import { assertOwnerUpdates, applyUpdate, checkUpdate, installLocation, projectsAround, upgradeProject } from "#runtime/self-update";

/**
 * Instalar y actualizar desde la terminal, de una vez (TR6, 1.7.3): `nilo setup`
 * y `nilo update`.
 *
 * La instalación es la misma que la de la ventana (`#install/guided`: qué falta,
 * plan, confirmación y resultado); aquí sólo se conversa. Todo se pregunta antes
 * y se escribe después de una única confirmación, así que dejarlo a medias no
 * deja nada escrito.
 *
 * `ui` es cómo se habla con el propietario: `say` enseña bloques, `print` un texto
 * ya hecho y `ask` espera una línea.
 */

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const cancelled = (error) => error?.code === "CANCELLED";

/** Sí o no; Intro es lo que va en mayúscula. */
async function confirm(ui, question, byDefault = true) {
  for (;;) {
    const answer = (await ui.ask(`${question} (${byDefault ? "S/n" : "s/N"}) `)).toLowerCase();
    if (!answer) return byDefault;
    if (["s", "si", "sí", "y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
    ui.say(["Contesta s o n."]);
  }
}

/** Una de varias, por su número. */
async function choose(ui, question, options) {
  ui.say([question, ...options.map(([, label], index) => `  ${index + 1}. ${label}`)]);
  for (;;) {
    const index = Number(await ui.ask(`Elige del 1 al ${options.length}: `)) - 1;
    if (options[index]) return options[index][0];
  }
}

/* ---------- Instalar ---------- */

/** La carpeta: la pedida o la actual. En la personal, donde se abre una terminal nueva, casi nunca está el proyecto. */
async function projectFolder({ project, cwd, home, ui }) {
  if (project !== undefined) return resolveProject(project);
  if (await resolveProject(cwd) !== await resolveProject(home)) return cwd;
  ui.say(["Estás en tu carpeta personal, y Nilo se pone en la de un proyecto."]);
  for (;;) {
    const answer = (await ui.ask("¿En qué carpeta está el tuyo? ")).replace(/^["']|["']$/g, "").replace(/^~(?=$|[\\/])/, home);
    const path = answer ? await resolveProject(answer).catch(() => null) : null;
    if (path && await exists(path)) return path;
    ui.say([{ status: "warn", text: answer ? `No encuentro la carpeta ${answer}` : "Escribe la ruta de la carpeta, o Ctrl+C para dejarlo" }]);
  }
}

const isAgentCli = (id) => AGENT_PROVIDERS[id]?.kind === "cli";

const systemDeps = { inspect: inspectGuidedRequirements, installer: createGuidedInstall, installCli: installGuidedCli, installAgent: installAgentCli, location: installLocation,
  async doctor(root) {
    const [{ doctor }, { refreshAgentAccounts }] = await Promise.all([import("#validation/doctor"), import("#agents/agent-accounts")]);
    await refreshAgentAccounts(root);
    return doctor(root);
  },
  connect: async (options) => (await import("#autonomy/accounts")).connectAccount(options) };

/** `nilo setup`: qué falta, qué va a hacer, y hecho. Devuelve lo que pasó. */
export async function guidedSetup({ project, ui, env = process.env, cwd = process.cwd(), home = homedir(), ...injected }) {
  const deps = { ...systemDeps, ...Object.fromEntries(Object.entries(injected).filter(([, value]) => value)) };
  ui.say([{ title: `Nilo ${VERSION}` }, "Miro qué tienes en este equipo…"]);
  const folder = await projectFolder({ project, cwd, home, ui });
  const needs = await deps.inspect();
  const agents = needs.providers.filter((provider) => needs[provider.id].state === "available");
  ui.say([{ status: needs.node.state === "available" ? "ok" : "fail", text: `Node.js ${needs.node.version ?? "no está"}` },
    { status: needs.git.state === "available" ? "ok" : "info", text: needs.git.state === "available" ? `Git ${needs.git.version ?? ""}`.trim() : "Git no está: sin él, Nilo guarda sus propias copias del proyecto" },
    ...agents.map((agent) => ({ status: "ok", text: [agent.label, needs[agent.id].version].filter(Boolean).join(" ") }))]);
  if (needs.node.state !== "available") throw new Error(`SETUP-NODE: Nilo necesita Node.js ${needs.nodeRequirement}; instálalo desde https://nodejs.org y vuelve a empezar`);

  // Las decisiones, antes de escribir nada.
  const steps = [];
  // Desde npx, la orden nilo no queda instalada; una global posterior no se cambia por ésta.
  if (deps.location().kind === "npx" && (needs.nilo.state !== "available" || compareReleases({ version: needs.nilo.version, line: RELEASE_LINE }, { version: VERSION, line: RELEASE_LINE }) < 0)) {
    steps.push({ text: `Instalar la orden nilo (versión ${VERSION}) para todo el equipo, con npm`, doing: "Instalo la orden nilo…", run: () => deps.installCli({ env }), retry: `npm install -g nilo-cli@${VERSION}` });
  }
  // Quien instala desde la terminal trabaja en ella; la app, si es lo único que hay.
  let agent = (agents.find((provider) => isAgentCli(provider.id)) ?? agents[0])?.id ?? null;
  if (!agent) {
    agent = await choose(ui, "Nilo trabaja a través de un agente, y aquí no hay ninguno. ¿Cuál instalo?",
      [...needs.providers.filter((provider) => isAgentCli(provider.id)).map((provider) => [provider.id, provider.label]), [null, "Ninguno: lo instalo yo después"]]);
    if (agent) steps.push({ text: `Instalar ${AGENT_PROVIDERS[agent].label}, con npm`, doing: `Instalo ${AGENT_PROVIDERS[agent].label}…`, run: () => deps.installAgent(agent), retry: `npm install -g ${AGENT_PROVIDERS[agent].npmPackage}` });
  }
  const installer = deps.installer({ env });
  const plan = await installer.preview({ project: folder });
  const present = plan.operation === "install" && await exists(join(plan.root, ".Nilo", "config.json"));
  if (!present) {
    const created = plan.actions.filter((action) => action.action === "create").length;
    steps.push({ text: plan.operation === "upgrade" ? `Poner al día Nilo en ${plan.root}, con copia de seguridad` : `Poner Nilo en ${plan.root}: ${plural(created, "fichero nuevo", "ficheros nuevos")}`,
      doing: plan.operation === "upgrade" ? "Pongo al día el proyecto…" : "Pongo Nilo en el proyecto…", run: () => installer.confirm() });
  }
  if (steps.length) {
    ui.say([{ title: "Esto es lo que voy a hacer" }, { list: steps.map((step) => step.text) },
      ...(plan.preservedInstructions.length && !present ? [{ status: "info", text: `Lo que ya decía ${plan.preservedInstructions.join(" y ")} se conserva` }] : [])]);
    if (!await confirm(ui, "¿Lo hago?")) {
      installer.cancel();
      ui.say(["No se ha cambiado nada."]);
      return { status: "cancelled", root: plan.root };
    }
    const done = [];
    for (const step of steps) {
      ui.say([step.doing]);
      try { await step.run(); } catch (error) {
        throw Object.assign(new Error(`SETUP-INCOMPLETE: ${error.message}. ${done.length ? `Ya está hecho: ${done.join("; ")}` : "No se ha cambiado nada en el proyecto"}. ${step.retry ? `Para ver qué pasó, prueba ${step.retry}; después` : "Cuando lo arregles"}, repite la instalación y seguirá por donde iba`), { code: "SETUP-INCOMPLETE", cause: error });
      }
      done.push(step.text);
    }
  } else ui.say([{ status: "ok", text: `Nilo ${VERSION} ya está en ${plan.root}` }]);

  const report = await deps.doctor(plan.root);
  ui.print(humanOutput("doctor", { ...report, checks: report.checks.filter((check) => check.status !== "INFO") }, ui.terminal, { detail: false }));
  const connected = isAgentCli(agent) ? await offerAccounts(ui, deps, env) : [];
  const command = isAgentCli(agent) ? AGENT_PROVIDERS[agent].command : null;
  const elsewhere = await resolveProject(cwd) !== plan.root;
  ui.say([{ title: "Listo. Ahora, a trabajar" },
    command ? { next: `${command} "${FIRST_REQUEST}"`, text: `${elsewhere ? `En ${plan.root}, a` : "A"}bre tu agente con la primera petición${needs[agent].session === "credentials-present" ? "" : "; te pedirá entrar con tu cuenta"}:` }
      : agent ? `Abre ${AGENT_PROVIDERS[agent].label}, entra en Code, elige ${plan.root} y pídele: ${FIRST_REQUEST}`
        : `Instala Claude Code (${AGENT_PROVIDERS.claude.guide}) o Codex (${AGENT_PROVIDERS.codex.guide}), ábrelo en ${plan.root} y pídele: ${FIRST_REQUEST}`,
    agent === "codex" ? "La primera vez, aprueba los hooks de Nilo en /hooks." : null,
    { text: "nilo top te enseña cómo va, nilo help lo que puedes hacer y nilo completion activa el tabulador.", color: "dim" }]);
  return { status: "ready", root: plan.root, ok: report.ok, connected };
}

/** Las cuentas que quiera añadir, de una en una. La instalación ya está hecha: dejarlo aquí no la deshace. */
async function offerAccounts(ui, deps, env) {
  const connected = [];
  try {
    ui.say([{ title: "Tus cuentas" }, "Trabajas con la que ya tiene abierta tu agente. Si tienes otra, ponle un nombre corto y la conecto (codex:NOMBRE si es de Codex)."]);
    for (;;) {
      const name = await ui.ask(connected.length ? "¿Otra más? (Intro para seguir) " : "Nombre de la otra cuenta (Intro para seguir): ");
      if (!name) break;
      try {
        const account = await deps.connect({ name, env, ui });
        connected.push(account.account);
        ui.say([{ status: "ok", text: `${account.account} está conectada`, command: `nilo account:use ${name}` }]);
      } catch (error) { if (cancelled(error)) throw error; ui.say([{ status: "warn", text: error.message }]); }
    }
  } catch (error) { if (!cancelled(error)) throw error; }
  return connected;
}

/* ---------- Actualizar ---------- */

const systemUpdate = { check: checkUpdate, install: applyUpdate, around: projectsAround, upgrade: upgradeProject,
  /** Cuántos agentes trabajan en un proyecto. Uno que esta versión no sabe leer no lo dice: lo juzgará su `upgrade`. */
  async workers() {
    const { liveNow } = await import("#view/project-view");
    return async (root) => (await liveNow(root).catch(() => ({ agents: [] }))).agents.filter((agent) => !agent.stale).length;
  } };

/**
 * `nilo update` de una vez: la versión, y con ella los proyectos. Cada proyecto lo
 * pone al día y lo comprueba la versión que se acaba de instalar. Con `yes` no
 * pregunta; sin `ui`, sólo devuelve lo que hizo.
 */
export async function guidedUpdate({ ui = null, yes = false, apply = false, project = null, env = process.env, ...injected }) {
  const deps = { ...systemUpdate, ...injected };
  const say = (blocks) => ui?.say(blocks);
  assertOwnerUpdates(env);
  // Antes de instalar: npm cambia los ficheros de esta misma instalación, y lo que se cargara después sería de la otra versión.
  const workers = await deps.workers();
  const check = await deps.check({ env });
  let version = VERSION;
  const result = { ...check, applied: false, projects: [] };
  if (!check.update_available) say([{ status: "ok", text: `Nilo ${VERSION} es la última versión` }]);
  else {
    say([{ status: "info", text: `Hay una versión nueva: ${check.latest} (tienes ${check.current})` }]);
    if (!apply && !yes && !await confirm(ui, "¿La instalo?")) { say(["No se ha cambiado nada."]); return result; }
    say([`Instalo Nilo ${check.latest}…`]);
    const installed = await deps.install({ env, project });
    if (!installed.applied) { say([installed.detail]); return { ...result, detail: installed.detail }; }
    Object.assign(result, { applied: true, installed: installed.installed });
    version = installed.installed;
    const news = headlines(installed.notes ?? "");
    say([{ status: "ok", text: `Nilo ${version} instalado` }, ...(news.length ? [{ title: "Qué trae" }, { list: news.slice(0, 10) }] : [])]);
  }

  const { behind, ahead } = await deps.around(version, { project, env });
  for (const later of ahead) result.projects.push({ root: later.root, from: later.version, status: "skipped", detail: `usa Nilo ${later.version}, posterior a ${version}` });
  const ready = [];
  for (const candidate of behind) {
    const working = await workers(candidate.root);
    if (working) result.projects.push({ root: candidate.root, from: candidate.version, status: "skipped", detail: `${plural(working, "agente")} ${working === 1 ? "trabaja" : "trabajan"} ahora en él: repite nilo update cuando acaben` });
    else ready.push(candidate);
  }
  if (behind.length + ahead.length) say([{ title: "Tus proyectos" }, ...ready.map((candidate) => ({ status: "info", text: `${candidate.root}: Nilo ${candidate.version}, por poner al día` })),
    ...result.projects.map((done) => ({ status: "warn", text: `${done.root}: se salta, ${done.detail}` }))]);
  let mode = "all";
  if (!yes && ready.length === 1) mode = await confirm(ui, `¿Lo pongo al día, con copia de seguridad, y lo compruebo?`) ? "all" : "none";
  else if (!yes && ready.length > 1) mode = await choose(ui, "¿Los pongo al día, con copia de seguridad, y los compruebo?", [["all", `Sí, los ${ready.length}`], ["each", "Uno por uno: me preguntas en cada uno"], ["none", "Ahora no"]]);
  for (const candidate of ready) {
    if (mode === "none" || (mode === "each" && !await confirm(ui, `¿${candidate.root}?`))) { result.projects.push({ root: candidate.root, from: candidate.version, status: "declined", detail: candidate.apply }); continue; }
    say([`Pongo al día ${candidate.root}…`]);
    const outcome = await deps.upgrade(candidate.root, { env });
    result.projects.push({ root: candidate.root, from: candidate.version, ...outcome });
    say([outcome.status === "updated" ? { status: "ok", text: `${candidate.root} está en Nilo ${version} y comprobado` } : { status: "fail", text: `${candidate.root}: ${outcome.detail}`, command: outcome.command }]);
  }
  const count = (status) => result.projects.filter((done) => done.status === status).length;
  if (ready.length && mode !== "none") say([{ title: "Resumen" }, { pairs: [["al día", count("updated")], ["con fallos", count("failed") || null], ["sin tocar", count("declined") + count("skipped") || null]] }]);
  else if (ready.length) say([{ next: "nilo update", text: "Cuando quieras ponerlos al día:" }]);
  return { ...result, failed: count("failed") > 0 };
}
