import { homedir } from "node:os";
import { join } from "node:path";
import { choose, confirm } from "#core/dialog";
import { exists, resolveProject } from "#core/paths";
import { compareReleases } from "#core/release-order";
import { either, locale, t } from "#core/texts";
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
 * ya hecho y `ask` espera una línea (`#core/dialog`).
 */

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/* ---------- Instalar ---------- */

/** La carpeta: la pedida o la actual. En la personal, donde se abre una terminal nueva, casi nunca está el proyecto. */
async function projectFolder({ project, cwd, home, ui }) {
  if (project !== undefined) return resolveProject(project);
  if (await resolveProject(cwd) !== await resolveProject(home)) return cwd;
  ui.say([t("Estás en tu carpeta personal, y Nilo trabaja en la de un proyecto.")]);
  for (;;) {
    const answer = (await ui.ask(t("¿En qué carpeta está el tuyo? "))).replace(/^["']|["']$/g, "").replace(/^~(?=$|[\\/])/, home);
    const path = answer ? await resolveProject(answer).catch(() => null) : null;
    if (path && await exists(path)) return path;
    ui.say([{ status: "warn", text: answer ? t`No encuentro la carpeta ${answer}` : t("Escribe la ruta de la carpeta, o Ctrl+C para dejarlo") }]);
  }
}

/** La propuesta de conectar cuentas y su guía (CU6, 1.7.4). */
const guideLoader = async () => (await import("#autonomy/account-guide")).offerGuide;
/** La propuesta de hablarle desde el celular (CI1, 1.8.0). */
const chatLoader = async () => (await import("#chat/offer")).offerChat;
/** La pregunta de si quiere ayudar a mejorar Nilo (TL1, 1.8.0). */
const improveLoader = async () => (await import("#runtime/improve")).askImprove;
const isAgentCli = (id) => AGENT_PROVIDERS[id]?.kind === "cli";

const systemDeps = { inspect: inspectGuidedRequirements, installer: createGuidedInstall, installCli: installGuidedCli, installAgent: installAgentCli, location: installLocation,
  async doctor(root) {
    const [{ doctor }, { refreshAgentAccounts }] = await Promise.all([import("#validation/doctor"), import("#agents/agent-accounts")]);
    await refreshAgentAccounts(root);
    return doctor(root);
  },
  accounts: guideLoader, chat: chatLoader, improve: improveLoader };

/** `nilo setup`: qué falta, qué va a hacer, y hecho. Devuelve lo que pasó. */
export async function guidedSetup({ project, ui, env = process.env, cwd = process.cwd(), home = homedir(), ...injected }) {
  const deps = { ...systemDeps, ...Object.fromEntries(Object.entries(injected).filter(([, value]) => value)) };
  ui.say([{ title: `Nilo ${VERSION}` }, t("Miro qué tienes en este equipo…")]);
  const folder = await projectFolder({ project, cwd, home, ui });
  const needs = await deps.inspect();
  const agents = needs.providers.filter((provider) => needs[provider.id].state === "available");
  ui.say([{ status: needs.node.state === "available" ? "ok" : "fail", text: t`Node.js ${needs.node.version ?? t("no está")}` },
    { status: needs.git.state === "available" ? "ok" : "info", text: needs.git.state === "available" ? `Git ${needs.git.version ?? ""}`.trim() : t("Git no está: sin él, Nilo guarda sus propias copias del proyecto") },
    ...agents.map((agent) => ({ status: "ok", text: [agent.label, needs[agent.id].version].filter(Boolean).join(" ") }))]);
  if (needs.node.state !== "available") throw new Error(t`SETUP-NODE: Nilo necesita Node.js ${needs.nodeRequirement}; instálalo desde https://nodejs.org y vuelve a empezar`);

  // Las decisiones, antes de escribir nada.
  const steps = [];
  // Desde npx, la orden nilo no queda instalada; una global posterior no se cambia por ésta.
  if (deps.location().kind === "npx" && (needs.nilo.state !== "available" || compareReleases({ version: needs.nilo.version, line: RELEASE_LINE }, { version: VERSION, line: RELEASE_LINE }) < 0)) {
    steps.push({ text: t`Instalar el programa Nilo ${VERSION} en este equipo, una vez para todos tus proyectos, con npm`, doing: t("Instalo el programa Nilo…"), run: () => deps.installCli({ env }), retry: `npm install -g nilo-cli@${VERSION}` });
  }
  // Quien instala desde la terminal trabaja en ella; la app, si es lo único que hay.
  let agent = (agents.find((provider) => isAgentCli(provider.id)) ?? agents[0])?.id ?? null;
  if (!agent) {
    agent = await choose(ui, t("Nilo trabaja a través de un agente, y aquí no hay ninguno. ¿Cuál instalo?"),
      [...needs.providers.filter((provider) => isAgentCli(provider.id)).map((provider) => [provider.id, provider.label]), [null, t("Ninguno: lo instalo yo después")]]);
    if (agent) steps.push({ text: t`Instalar ${AGENT_PROVIDERS[agent].label}, con npm`, doing: t`Instalo ${AGENT_PROVIDERS[agent].label}…`, run: () => deps.installAgent(agent), retry: `npm install -g ${AGENT_PROVIDERS[agent].npmPackage}` });
  }
  const installer = deps.installer({ env });
  const plan = await installer.preview({ project: folder });
  const present = plan.operation === "install" && await exists(join(plan.root, ".Nilo", "config.json"));
  if (!present) {
    const created = plan.actions.filter((action) => action.action === "create").length;
    steps.push({ text: plan.operation === "upgrade" ? t`Poner al día el proyecto ${plan.root}, con copia de seguridad` : t`Preparar ${plan.root} para trabajar con Nilo: ${plural(created, t("fichero nuevo"), t("ficheros nuevos"))}`,
      doing: plan.operation === "upgrade" ? t("Pongo al día el proyecto…") : t("Preparo el proyecto…"), run: () => installer.confirm() });
  }
  if (steps.length) {
    ui.say([{ title: t("Esto es lo que voy a hacer") }, { list: steps.map((step) => step.text) },
      ...(plan.preservedInstructions.length && !present ? [{ status: "info", text: t`Lo que ya decía ${plan.preservedInstructions.join(t(" y "))} se conserva` }] : [])]);
    if (!await confirm(ui, t("¿Lo hago?"))) {
      installer.cancel();
      ui.say([t("No se ha cambiado nada.")]);
      return { status: "cancelled", root: plan.root };
    }
    const done = [];
    for (const step of steps) {
      ui.say([step.doing]);
      try { await step.run(); } catch (error) {
        throw Object.assign(new Error(t`SETUP-INCOMPLETE: ${error.message}. ${done.length ? t`Ya está hecho: ${done.join("; ")}` : t("No se ha cambiado nada en el proyecto")}. ${step.retry ? t`Para ver qué pasó, prueba ${step.retry}; después` : t("Cuando lo arregles")}, repite la instalación y seguirá por donde iba`), { code: "SETUP-INCOMPLETE", cause: error, errorClass: error.errorClass });
      }
      done.push(step.text);
    }
  } else ui.say([{ status: "ok", text: t`${plan.root} ya trabaja con Nilo ${VERSION}` }]);

  const report = await deps.doctor(plan.root);
  ui.print(humanOutput("doctor", { ...report, checks: report.checks.filter((check) => check.status !== "INFO") }, ui.terminal, { detail: false }));
  const connected = isAgentCli(agent) ? await (await deps.accounts())({ ui, env }) : [];
  const chat = isAgentCli(agent) ? await (await deps.chat())({ ui, env, project: plan.root }) : null;
  const improve = await (await deps.improve())({ ui, env });
  const command = isAgentCli(agent) ? AGENT_PROVIDERS[agent].command : null;
  const inside = isAgentCli(agent) && needs[agent].session === "credentials-present";
  const elsewhere = await resolveProject(cwd) !== plan.root;
  ui.say([{ title: t("Listo. Ahora, a trabajar") },
    command ? { next: command, text: elsewhere ? t`En ${plan.root}, abre tu agente y pídele lo que necesites${either(inside, "", "; te pedirá entrar con tu cuenta")}:` : t`Abre tu agente y pídele lo que necesites${either(inside, "", "; te pedirá entrar con tu cuenta")}:` }
      : agent ? t`Abre ${AGENT_PROVIDERS[agent].label}, entra en Code, elige ${plan.root} y pídele lo que necesites`
        : t`Instala Claude Code (${AGENT_PROVIDERS.claude.guide}) o Codex (${AGENT_PROVIDERS.codex.guide}), ábrelo en ${plan.root} y pídele lo que necesites`,
    { text: t`Si quieres que antes conozca tu proyecto, empieza por: «${FIRST_REQUEST}»`, color: "dim" },
    agent === "codex" ? t("La primera vez, aprueba los hooks de Nilo en /hooks.") : null,
    { text: t("nilo top te enseña cómo va, nilo help lo que puedes hacer y nilo completion activa el tabulador."), color: "dim" },
    // Nilo es uno por equipo: quien abre otro proyecto no lo instala otra vez (TX1, 1.8.0).
    { text: t("Nilo está una vez en este equipo. Para otro proyecto, abre su carpeta y repite nilo setup."), color: "dim" }]);
  return { status: "ready", root: plan.root, ok: report.ok, connected, chat, ...(improve ? { improve } : {}) };
}

/* ---------- Actualizar ---------- */

const systemUpdate = { check: checkUpdate, install: applyUpdate, around: projectsAround, upgrade: upgradeProject, accounts: guideLoader, chat: chatLoader, improve: improveLoader,
  /** Quién trabaja en un proyecto. Uno que esta versión no sabe leer no lo dice: lo juzgará su `upgrade`. */
  async workers() {
    const [{ liveNow }, { retireSubagents }, { settledAgents }] = await Promise.all([import("#view/project-view"), import("#runtime/live-subagents"), import("#agents/delegation-store")]);
    return async (root) => {
      // Sin poder retirar los que terminaron se cuentan todos: se salta de más, nunca de menos.
      try { await retireSubagents(root, { closed: await settledAgents(root) }); } catch { /* se cuentan todos */ }
      try {
        return (await liveNow(root)).agents.filter((agent) => !agent.stale);
      } catch { return []; }
    };
  } };

const since = (iso) => new Date(iso).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" });
/** Quiénes son, en pocas palabras: su papel, en qué y desde cuándo. */
const whoWorks = (agents) => agents.slice(0, 3).map((agent) => [agent.role ?? t("un agente"), agent.target ? t`en ${agent.target}` : null, agent.since ? t`desde el ${since(agent.since)}` : null].filter(Boolean).join(" ")).join("; ")
  + (agents.length > 3 ? t` y ${agents.length - 3} más` : "");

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
  const [workers, offerAccounts, offerChat] = await Promise.all([deps.workers(), deps.accounts(), deps.chat()]);
  const check = await deps.check({ env });
  let version = VERSION;
  const result = { ...check, applied: false, projects: [] };
  if (!check.update_available) say([{ status: "ok", text: t`El programa está al día: Nilo ${VERSION} es la última versión` }]);
  else {
    say([{ status: "info", text: t`Hay una versión nueva del programa: ${check.latest} (tienes ${check.current})` }]);
    if (!apply && !yes && !await confirm(ui, t("¿La instalo?"))) { say([t("No se ha cambiado nada.")]); return result; }
    say([t`Instalo Nilo ${check.latest}…`]);
    const installed = await deps.install({ env, project });
    if (!installed.applied) { say([installed.detail]); return { ...result, detail: installed.detail }; }
    Object.assign(result, { applied: true, installed: installed.installed });
    version = installed.installed;
    const news = headlines(installed.notes ?? "");
    say([{ status: "ok", text: t`El programa ya es Nilo ${version}` }, ...(news.length ? [{ title: t("Qué trae") }, { list: news.slice(0, 10) }] : [])]);
  }

  const { behind, ahead } = await deps.around(version, { project, env });
  for (const later of ahead) result.projects.push({ root: later.root, from: later.version, status: "skipped", detail: t`lo preparó Nilo ${later.version}, posterior a ${version}` });
  const ready = [];
  for (const candidate of behind) {
    const working = await workers(candidate.root);
    if (working.length) result.projects.push({ root: candidate.root, from: candidate.version, status: "skipped", command: candidate.apply,
      detail: t`${plural(working.length, t("agente"))} ${either(working.length === 1, "trabaja", "trabajan")} ahora en él (${whoWorks(working)}). El programa ya es Nilo ${version}; el proyecto sigue en ${candidate.version} hasta que acaben y ejecutes ${candidate.apply}` });
    else ready.push(candidate);
  }
  if (behind.length + ahead.length) say([{ title: t("Tus proyectos") }, ...ready.map((candidate) => ({ status: "info", text: t`${candidate.root}: sigue en la versión ${candidate.version}, por poner al día` })),
    ...result.projects.map((done) => ({ status: "warn", text: t`${done.root}: se salta, ${done.detail}` }))]);
  let mode = "all";
  if (!yes && ready.length === 1) mode = await confirm(ui, t`¿Lo pongo al día, con copia de seguridad, y lo compruebo?`) ? "all" : "none";
  else if (!yes && ready.length > 1) mode = await choose(ui, t("¿Los pongo al día, con copia de seguridad, y los compruebo?"), [["all", t`Sí, los ${ready.length}`], ["each", t("Uno por uno: me preguntas en cada uno")], ["none", t("Ahora no")]]);
  for (const candidate of ready) {
    if (mode === "none" || (mode === "each" && !await confirm(ui, t`¿${candidate.root}?`))) { result.projects.push({ root: candidate.root, from: candidate.version, status: "declined", detail: candidate.apply }); continue; }
    say([t`Pongo al día ${candidate.root}…`]);
    const outcome = await deps.upgrade(candidate.root, { env });
    result.projects.push({ root: candidate.root, from: candidate.version, ...outcome });
    say([outcome.status === "updated" ? { status: "ok", text: t`${candidate.root} ya trabaja con Nilo ${version}, comprobado` } : { status: "fail", text: `${candidate.root}: ${outcome.detail}`, command: outcome.command }, ...(outcome.codex_approval ? [{ status: "warn", text: outcome.codex_approval }] : [])]);
  }
  const count = (status) => result.projects.filter((done) => done.status === status).length;
  if (ready.length && mode !== "none") say([{ title: t("Resumen") }, { pairs: [[t("al día"), count("updated")], [t("con fallos"), count("failed") || null], [t("sin tocar"), count("declined") + count("skipped") || null]] }]);
  else if (ready.length) say([{ next: "nilo update", text: t("Cuando quieras ponerlos al día:") }]);
  const connected = ui && !yes ? await offerAccounts({ ui, env }) : [];
  const chat = ui && !yes ? await offerChat({ ui, env, project: project ?? "." }) : null;
  if (ui && !yes) await (await deps.improve())({ ui, env });
  return { ...result, ...(connected.length ? { connected } : {}), ...(chat ? { chat } : {}), failed: count("failed") > 0 };
}
