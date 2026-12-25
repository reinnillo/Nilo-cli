import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { listExternalRuns } from "#agents/external-runs";
import { activePauses } from "#agents/external-providers";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { autonomySettings, liveLeases, readPresence, terminalPresence } from "#agents/relay-state";
import { projectAutonomy } from "#autonomy/activation";
import { INSPECT_MOTIVE } from "#autonomy/inspection-schedule";
import { readResume } from "#autonomy/resume-store";
import { isAlive, listUnattended } from "#autonomy/unattended-store";
import { chatPaths, listConversations, readConversation } from "#chat/conversation";
import { openChatProjects } from "#chat/projects";
import { accountLabel, sendMessage, turnAlive } from "#chat/turn";
import { either, locale, t, toOwner } from "#core/texts";
import { PROJECT_GATE, answerQuestions, listHumanGates, pendingQuestions, readHumanGate } from "#work/human-gate";
import { riskyApprovals } from "#work/risky-approvals";

/**
 * Lo que Nilo le cuenta al propietario sin que pregunte (CH5, 1.7.5): las preguntas que
 * esperan su decisión, lo que terminó mientras no estaba y las cuentas que dejaron de servir.
 *
 * Nadie manda avisos: quien escucha los chats mira cada poco el estado que Nilo ya guarda
 * de los proyectos abiertos al chat. Así un canal caído no frena el trabajo, y lo ya
 * avisado se guarda junto a la bandeja: un reinicio ni lo repite ni lo pierde.
 *
 * Lo que pasa con él en la terminal no se avisa. Estar es haber escrito ahí hace menos de
 * `presence_minutes`: un final cuenta si al ocurrir no estaba y no ha vuelto; una pregunta
 * espera a que deje de estar. Lo que pidió desde el chat no espera a nada.
 */

const LOOK_MS = 15_000;
/** Lo que terminó hace más de esto ya no es noticia: el equipo estuvo apagado o acaba de abrir el proyecto. */
const NEWS_MS = 24 * 60 * 60_000;
/** Lo que se deja pasar tras un final, por si lo sigue otro: entre dos sesiones desatendidas, el despertar siguiente. */
const SETTLE_MS = 60_000;
const NEXT_WAKE_MS = 20 * 60_000;
/** Una tanda como la de la terminal. Más de golpe se anuncian juntas y él las abre. */
const TOGETHER = 4;
const EXCERPT_CHARS = 500;

export const NOTICE_KINDS = Object.freeze(["questions", "endings", "accounts"]);
const DEFAULTS = Object.freeze({ questions: true, endings: true, accounts: true, brief: false, changed_at: null });

const settingsPath = (env) => join(chatPaths(env).home, "notify.json");

/** Qué avisa Nilo por el chat en esta máquina. */
export async function noticeSettings(env = process.env) {
  return { ...DEFAULTS, ...((await exists(settingsPath(env))) ? (await readJson(settingsPath(env))).notify : {}) };
}

/** `nilo chat:notify [--only LISTA | --all | --off] [--brief | --full]`. */
export async function configureNotices({ only = null, brief = null, env = process.env, now = new Date() } = {}) {
  const current = await noticeSettings(env);
  if (only === null && brief === null) return current;
  const unknown = (only ?? []).filter((kind) => !NOTICE_KINDS.includes(kind));
  if (unknown.length) throw new Error(t`CHAT-NOTIFY: ${unknown.join(", ")} no es un aviso; hay ${NOTICE_KINDS.join(", ")}`);
  const chosen = { ...current, ...(only ? Object.fromEntries(NOTICE_KINDS.map((kind) => [kind, only.includes(kind)])) : {}), ...(brief === null ? {} : { brief }), changed_at: now.toISOString() };
  await writeJsonAtomic(settingsPath(env), { schema_version: "1.0.0", notify: chosen });
  return chosen;
}

const short = (text) => createHash("sha256").update(text).digest("hex").slice(0, 14);
const excerpt = (text) => { const clean = String(text ?? "").trim(); return clean.length > EXCERPT_CHARS ? `${clean.slice(0, EXCERPT_CHARS).trimEnd()}…` : clean; };
const clock = (iso) => new Date(iso).toLocaleString(locale(), { weekday: "long", hour: "2-digit", minute: "2-digit" });
const lasted = (ms) => { const minutes = Math.max(1, Math.round(ms / 60_000)); return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`; };
const count = (total, one, many) => `${total} ${total === 1 ? one : many}`;
const choiceText = (choice) => (choice?.other !== undefined ? choice.other : [choice].flat().join(", "));
/** Lo delicado que se aprobó sin él (RA1, 1.8.0): cuántos cambios, cuáles y si los juzgó un agente aparte. */
function riskyText(approved, brief) {
  if (!approved.length) return "";
  const apart = approved.every((entry) => entry.own_process);
  const head = `${approved.length === 1 ? t("Se aprobó un cambio delicado") : t`Se aprobaron ${approved.length} cambios delicados`}${apart ? t`, ${either(approved.length === 1, "revisado", "revisados")} por un agente aparte` : ""}`;
  return brief ? `${head}.` : `${head}: ${approved.slice(0, TOGETHER).map((entry) => t`«${excerpt(entry.goal)}»`).join(", ")}${approved.length > TOGETHER ? t` y ${approved.length - TOGETHER} más` : ""}.`;
}
const newest = (dates) => Math.max(0, ...dates.map((date) => Date.parse(date ?? "") || 0));

const WHY = toOwner(() => Object.freeze({ EXHAUSTED: t("la cuenta se quedó sin cupo"), AUTH: t("la cuenta perdió la sesión"), INTERRUPTED: t("se detuvo antes de acabar"), TIMED_OUT: t("llegó a su límite de tiempo"), FAILED: t("falló") }));

export class Notices {
  constructor({ env = process.env, now = Date.now, options = {} } = {}) {
    Object.assign(this, { env, now, options: { ...options, env }, looked: 0 });
    this.answers = { gate: (...args) => this.answer(...args), reveal: (...args) => this.reveal(...args) };
  }

  /** Mira si hay algo que contar y lo deja en la bandeja, junto con que ya se contó. */
  async look(outbox) {
    if (this.now() - this.looked < LOOK_MS) return;
    this.looked = this.now();
    const { state } = outbox;
    const settings = await noticeSettings(this.env);
    const roots = await openChatProjects(this.env);
    const before = state.notices ?? { projects: {}, told: {} };
    const at = new Date(this.now()).toISOString();
    // Un proyecto se mira desde que se ve abierto: lo que terminó antes no es noticia.
    const notices = { projects: Object.fromEntries(roots.map((root) => [root, before.projects[root] ?? at])), told: { ...before.told }, problems: {} };
    const questions = [];
    const news = [];
    const pending = new Set();
    await this.settle(outbox, roots, (root) => !roots.includes(root));
    for (const root of roots) {
      try {
        const from = Math.max(Date.parse(notices.projects[root]), Date.parse(settings.changed_at ?? "") || 0, this.now() - NEWS_MS);
        await this.settle(outbox, roots, (own) => own === root);
        const owner = await this.owner(root);
        const waiting = await this.questions(root, { state });
        for (const question of waiting) pending.add(question.key);
        // La que se abrió desde el chat no espera a que él deje la terminal.
        if (settings.questions) questions.push(...waiting.filter((question) => !notices.told[question.key] && (question.chat || !owner.here)));
        if (settings.endings) news.push(...await this.endings(root, { owner, from, told: notices.told, brief: settings.brief }));
        if (settings.accounts) news.push(...await this.pauses(root, { owner, from }));
      } catch (error) {
        // Un proyecto ilegible no calla a los demás; lo dice `nilo chat:status`.
        notices.problems[root] = String(error.message).slice(0, 300);
      }
    }
    // La misma cuenta puede faltar en varios proyectos: se dice una vez.
    const fresh = news.filter((item, index) => !notices.told[item.keys[0]] && news.findIndex((other) => other.keys[0] === item.keys[0]) === index);
    if (fresh.length) outbox.say(null, fresh.map((item) => item.text).join("\n\n"));
    this.askAll(outbox, questions, { brief: settings.brief, quiet: fresh.length > 0 });
    for (const key of [...fresh.flatMap((item) => item.keys), ...questions.map((question) => question.key)]) notices.told[key] = at;
    // Se olvida lo que ya no puede volver a salir: un final viejo, o una pregunta que nadie espera.
    notices.told = Object.fromEntries(Object.entries(notices.told).filter(([key, when]) => pending.has(key) || this.now() - Date.parse(when) < 2 * NEWS_MS));
    if (JSON.stringify(notices) === JSON.stringify(before)) return;
    state.notices = notices;
    await outbox.save();
  }

  /** Dónde está él: si escribió hace poco en una terminal de este proyecto, y cuándo fue la última vez. */
  async owner(root) {
    const { presence_minutes: minutes } = await autonomySettings(root);
    const sessions = await readPresence(root);
    const last = Date.parse(terminalPresence(sessions)?.last_prompt_at ?? "") || 0;
    const away = minutes * 60_000;
    return { sessions, last, away, here: this.now() - last < away,
      /** Algo que pasó en `at`, ¿se lo perdió? */
      missed: (when) => when - last >= away && this.now() - when >= SETTLE_MS };
  }

  /** Las que esperan en un proyecto, con el hilo de la conversación que las abrió, si fue una de este chat. */
  async questions(root, { state }) {
    const found = [];
    for (const { initiative_id: initiative } of (await listHumanGates({ project: root })).initiatives) {
      for (const question of pendingQuestions(await readHumanGate(root, initiative))) {
        const conversation = state.conversations[question.opened_by?.conversation] ? question.opened_by.conversation : null;
        found.push({ key: `gate:${root}:${initiative}:${question.id}`, chat: Boolean(conversation), root, initiative, question: question.id, thread: conversation ? state.conversations[conversation].thread : null, entry: question });
      }
    }
    return found;
  }

  /** Las preguntas de un mismo proyecto, una a una o, si son muchas o él prefiere no enseñarlas, juntas tras un botón. */
  askAll(outbox, questions, { brief, quiet }) {
    let silent = quiet;
    for (const root of new Set(questions.map((question) => question.root))) {
      const own = questions.filter((question) => question.root === root);
      if (!brief && own.length <= TOGETHER) { for (const question of own) { this.ask(outbox, question, { quiet: silent }); silent = true; } continue; }
      outbox.ask(null, { id: `v-${short(own.map((question) => question.key).join())}`, kind: "reveal", quiet: silent, options: [{ label: t("Ver") }], items: own.map(({ entry, ...item }) => item),
        text: own.length === 1 ? t`Te espera una pregunta en **${basename(root)}**.` : t`Te esperan ${own.length} preguntas en **${basename(root)}**.` });
      silent = true;
    }
  }

  ask(outbox, { key, root, initiative, thread, entry }, { quiet = false } = {}) {
    const about = initiative === PROJECT_GATE ? basename(root) : `${basename(root)} · ${initiative}`;
    const held = entry.retains === false ? "" : entry.affects.length ? t`Mientras no contestes ${either(entry.affects.length === 1, "espera", "esperan")} ${entry.affects.join(", ")}; lo demás sigue.`
      : t("Mientras no contestes espera todo ese trabajo; lo demás sigue.");
    const yesno = entry.kind === "authorization";
    outbox.ask(thread, { id: `g-${short(key)}`, kind: "gate", key, root, initiative, question: entry.id, quiet, yesno, multi: entry.multi_select === true, other: !yesno, options: entry.options,
      text: [`**${about}**`, entry.question, [entry.recommended ? t`Recomendada: **${entry.recommended}**.` : "", held].filter(Boolean).join(" ")].filter(Boolean).join("\n\n") });
  }

  /** Cierra en el chat lo que ya se contestó en otro sitio, o lo que ya no se puede contestar. */
  async settle(outbox, roots, mine) {
    for (const ask of outbox.state.asks.filter((entry) => entry.open && entry.kind === "gate" && mine(entry.root))) {
      const outcome = await this.outcome(ask, roots);
      if (outcome) outbox.close(ask, outcome);
    }
    for (const ask of outbox.state.asks.filter((entry) => entry.open && entry.kind === "reveal" && mine(entry.items[0].root))) {
      if ((await Promise.all(ask.items.map((item) => this.outcome(item, roots)))).every(Boolean)) outbox.close(ask, t("Ya no esperan respuesta"));
    }
  }

  /** Cómo quedó una pregunta que ya no espera, o null si sigue esperando. */
  async outcome({ root, initiative, question }, roots) {
    if (!roots.includes(root)) return t("El proyecto ya no está abierto al chat");
    const entry = (await readHumanGate(root, initiative)).questions.find((other) => other.id === question);
    if (!entry) return t("Ya no espera respuesta");
    return entry.answer ? t`Ya estaba contestada: ${choiceText(entry.answer.choice)}` : null;
  }

  async reveal(ask, option, { desk: { outbox } }) {
    const roots = await openChatProjects(this.env);
    outbox.close(ask, t("Abierta"));
    let shown = 0;
    for (const item of ask.items) {
      if (await this.outcome(item, roots)) continue;
      const entry = (await readHumanGate(item.root, item.initiative)).questions.find((question) => question.id === item.question);
      this.ask(outbox, { ...item, entry }, { quiet: true });
      shown += 1;
    }
    if (!shown) outbox.say(ask.thread, t("Ya no espera ninguna: se contestaron en otro sitio."));
  }

  /** Lo que él contesta: queda en el Human-Gate, como si lo dijera en la terminal, y el trabajo sigue por donde pueda. */
  async answer(ask, option, { event, desk }) {
    const { outbox } = desk;
    const { root, initiative } = ask;
    const roots = await openChatProjects(this.env);
    const settled = await this.outcome(ask, roots);
    if (settled) { outbox.close(ask, settled); outbox.say(ask.thread, `${settled}.`); return; }
    const chosen = typeof option === "object" && !Array.isArray(option) ? option : { choice: Array.isArray(option) ? option.map((index) => ask.options[index].label) : ask.options[option].label };
    let gate;
    try {
      gate = await answerQuestions(root, initiative, [{ question_id: ask.question, ...chosen }], { via: "chat", from: { channel: outbox.adapter.id, message: event.key } });
    } catch (error) {
      // La contestó en la terminal mientras tocaba aquí: vale la primera.
      const outcome = /^HUMAN-GATE-ALREADY-ANSWERED/.test(error.message) ? await this.outcome(ask, roots) : null;
      if (!outcome) throw error;
      outbox.close(ask, outcome);
      outbox.say(ask.thread, `${outcome}.`);
      return;
    }
    const said = choiceText(chosen.other === undefined ? chosen.choice : chosen);
    outbox.close(ask, said);
    outbox.say(ask.thread, t`Guardado: **${said}**. ${await this.follow(gate, ask, desk)}`);
  }

  /** Quién sigue con lo contestado: la conversación que preguntó, la lista desatendida o, si nadie, lo que falta para que siga. */
  async follow(gate, ask, desk) {
    const { root, initiative, question } = ask;
    const { opened_by: opened } = gate.questions.find((entry) => entry.id === question);
    const id = desk.state.conversations[opened?.conversation] ? opened.conversation : null;
    if (id) {
      const own = gate.questions.filter((entry) => entry.opened_by?.conversation === id);
      const waiting = own.filter((entry) => !entry.answer).length;
      if (waiting) return t`${either(waiting === 1, "Falta", "Faltan")} ${count(waiting, t("pregunta"), t("preguntas"))} de esta conversación.`;
      const conversation = await readConversation(id, this.env);
      const answered = own.filter((entry) => entry.id === question || Date.parse(entry.answer.answered_at) > (Date.parse(conversation.last_turn?.finished_at ?? "") || 0));
      await sendMessage(id, { key: `gate-${short(ask.key)}`, text: [t`Ya contesté en el Human-Gate de ${initiative}:`, ...answered.map((entry) => `- ${entry.id}, ${entry.question} → ${choiceText(entry.answer.choice)}`), t("Sigue con el trabajo.")].join("\n") }, this.options);
      return t("Sigo con ello.");
    }
    const autonomy = await projectAutonomy(root, { env: this.env });
    if (autonomy.active && (initiative === PROJECT_GATE || autonomy.initiatives.includes(initiative))) return t("Nilo lo retoma solo en unos minutos.");
    return t`Nadie trabaja en ello desde aquí. Si lo dejaste abierto en la terminal, sigue allí; si no, escríbeme «sigue${initiative === PROJECT_GATE ? "" : t` con ${initiative}`}».`;
  }

  /** Lo que acabó sin él delante y ya nadie sigue. */
  async endings(root, { owner, from, told, brief }) {
    const name = `**${basename(root)}**`;
    const inTime = (when) => when > from && owner.missed(when);
    const found = [];
    const sessions = (await listUnattended(root, { includeArchived: false })).filter((session) => session.motive !== INSPECT_MOTIVE);
    const live = sessions.some((session) => isAlive(session, this.now()));
    const endOf = (session) => Date.parse(session.finished_at ?? session.heartbeat_at ?? session.started_at);
    const keyOf = (session) => `una:${root}:${session.session_id}`;
    const ended = sessions.filter((session) => !told[keyOf(session)] && !isAlive(session, this.now()) && inTime(endOf(session)));
    if (ended.length && !live) {
      const last = ended.at(-1);
      const { active, state } = await projectAutonomy(root, { env: this.env });
      if (!active || this.now() - endOf(last) >= NEXT_WAKE_MS) {
        const spent = ended.reduce((sum, session) => sum + Math.max(0, endOf(session) - Date.parse(session.started_at)), 0);
        const risky = riskyText(await riskyApprovals(root, ended.map((session) => session.started_at).sort()[0]), brief);
        const why = last.status === "COMPLETED" ? "" : t` La última vez no acabó bien: ${WHY[last.status === "RUNNING" ? "INTERRUPTED" : last.status] ?? t("no terminó")}.`;
        found.push({ keys: ended.map(keyOf), text: [t`Nilo trabajó solo en ${name} ${lasted(spent)}${ended.length > 1 ? t`, en ${ended.length} sesiones` : ""}, y ya paró.${either(state === "completed", " Terminó la lista que le dejaste.", "")}${why}`, risky, brief ? "" : excerpt(last.last_message)].filter(Boolean).join("\n") });
      }
    }
    for (const [session, entry] of Object.entries(owner.sessions)) {
      const when = Date.parse(entry.ended_at ?? "");
      // Lo que tardó menos lo vio él mismo: seguía ahí.
      if (entry.chat || !(when > from) || owner.last > Date.parse(entry.last_prompt_at) || !owner.missed(when)) continue;
      found.push({ keys: [`turn:${root}:${session}:${entry.ended_at}`], text: [t`Lo que dejaste en la terminal en ${name} terminó, tras ${lasted(when - Date.parse(entry.last_prompt_at))}, y te espera.`, brief ? "" : excerpt(entry.last_message)].filter(Boolean).join("\n") });
    }
    return [...found, ...await this.loose(root, { name, owner, sessions, live, inTime, told })];
  }

  /** Los agentes que terminaron sin que nadie recogiera su trabajo: con una sesión detrás, lo cuenta el final de ella. */
  async loose(root, { name, owner, sessions, live, inTime, told }) {
    const runs = await listExternalRuns(root, {}, { includeArchived: false, now: this.now() });
    const keyOf = (run) => `run:${root}:${run.run_id}`;
    const ended = runs.filter((run) => run.status !== "RUNNING" && !told[keyOf(run)] && inTime(Date.parse(run.finished_at)));
    if (!ended.length || live || runs.some((run) => run.status === "RUNNING") || Object.keys(await liveLeases(root, { now: new Date(this.now()) })).length) return [];
    const conversations = (await listConversations(this.env)).filter((conversation) => conversation.project === root);
    for (const conversation of conversations) if (await turnAlive(conversation, { env: this.env, now: this.now() })) return [];
    const picked = newest([...sessions.map((session) => session.finished_at ?? session.heartbeat_at), ...Object.values(owner.sessions).map((entry) => entry.ended_at), ...conversations.map((conversation) => conversation.last_turn?.finished_at)]);
    const alone = ended.filter((run) => Date.parse(run.finished_at) > picked);
    if (!alone.length) return [];
    const lines = alone.map((run) => `- ${run.role_run?.role ?? t("agente")}${run.work_item_id ? t` en ${run.work_item_id}` : ""}: ${run.status === "COMPLETED" ? t("terminado") : WHY[run.status] ?? t("no terminó")}`);
    return [{ keys: alone.map(keyOf), text: [t`Terminó el trabajo que quedaba en marcha en ${name}, y nadie lo ha recogido:`, ...lines, t("Escríbeme «sigue» para continuar.")].join("\n") }];
  }

  /** Las cuentas que se quedaron sin cupo o sin sesión. Las de un turno de chat ya se dijeron en él. */
  async pauses(root, { owner, from }) {
    const found = [];
    for (const { provider, account, key, reason, since, until, session_id: session } of await activePauses(root, { now: this.now(), env: this.env })) {
      const when = Date.parse(since);
      if (!(when > from) || !owner.missed(when)) continue;
      if (session && (await listConversations(this.env)).some((conversation) => conversation.provider_session === session || conversation.id === session)) continue;
      const agent = EXTERNAL_AGENTS[provider];
      const label = t`La cuenta ${accountLabel(key)}${account === "default" ? "" : t` de ${agent.name}`}`;
      const resumes = (await readResume(this.env)).appointments.some((entry) => entry.session_id === session);
      found.push({ keys: [`pause:${key}:${since}`], text: reason === "AUTH"
        ? t`${label} perdió la sesión. En ese equipo: ${account === "default" ? agent.auth.login : `nilo account:connect ${account}${provider === "claude" ? "" : ` --provider ${provider}`}`}`
        : t`${label} se quedó sin cupo${until ? t`; vuelve el ${clock(until)}` : ""}.${either(resumes, " Entonces Nilo sigue solo donde quedó.", "")}` });
    }
    return found;
  }
}
