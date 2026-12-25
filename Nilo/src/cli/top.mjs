import { clip, printable, wrap } from "#core/terminal";
import { listAccounts } from "#autonomy/accounts";
import { either, locale, t } from "#core/texts";
import { liveNow, livePlan } from "#view/project-view";
import { describePolling, watchState } from "#view/watch";
import { answerHumanGate } from "#work/human-gate";

/**
 * El proyecto en vivo dentro de la terminal (TR4, 1.7.3): `nilo top`, y el
 * resumen que da `nilo` a solas.
 *
 * No lee ningún fichero de estado: pinta `liveNow` y `livePlan`, que salen de los mismos
 * lectores que la página, y se entera de los cambios por el mismo observador.
 * Contestar una pregunta va por `answerHumanGate`, como `human-gate:answer`.
 *
 * Son tres piezas sueltas: `press` dice qué hace una tecla, `frame` qué líneas se
 * ven y `runTop` las une a la terminal, que deja siempre como estaba.
 */

/** Cada cuánto se refresca el reloj, y cada cuántas veces se relee lo que no avisa: los cupos y un run que dejó de latir. */
const TICK_MS = 10_000;
const REREAD_TICKS = 6;
const DEBOUNCE_MS = 120;

/** Lo que cambia a cada rato: quién trabaja, qué te espera y tus cupos. */
async function readNow(root, { env = process.env, now = new Date() } = {}) {
  const [view, accounts] = await Promise.all([liveNow(root), listAccounts({ env, now })]);
  return { ...view, accounts: accounts.accounts.filter((account) => account.limits || account.principal && account.credential !== "session") };
}

/** Todo de una vez, para el resumen de `nilo` a solas. */
export async function readTop(root, options = {}) {
  const [now, plan] = await Promise.all([readNow(root, options), livePlan(root)]);
  return { ...now, ...plan };
}

// Hasta que llega el plan, no se sabe el avance ni lo siguiente.
const NO_PLAN = Object.freeze({ progress: Object.freeze({ closed: 0, total: 0 }), next: null, blockers: Object.freeze([]) });

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const waiting = (count) => t`Te ${either(count === 1, "espera", "esperan")} ${plural(count, t("pregunta"))}`;
const questionsOf = (model) => model.gate.initiatives.flatMap((initiative) => initiative.questions.map((question) => ({ ...question, initiative: initiative.initiative_id })));
const keyOf = (question) => `${question.initiative}#${question.id}`;

/** Cuánto lleva algo empezado: `45 s`, `12 min`, `2 h 05`. */
export function lasting(iso, now) {
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(iso ?? "")) / 1000));
  if (Number.isNaN(seconds)) return "";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
}

const hour = (date) => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

/** Cuándo vuelve un cupo: la hora si es hoy; si no, también el día. */
function renews(iso, now) {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "";
  return date.toDateString() === now.toDateString() ? hour(date) : `${date.toLocaleDateString(locale(), { weekday: "short" })} ${hour(date)}`;
}

/* ---------- Teclado ---------- */

export const INITIAL = Object.freeze({ mode: "list", selected: null, option: 0, marked: Object.freeze([]), text: "", answer: null, notice: null });

/** Las teclas de lo que llega de una vez: puede traer varias, o un texto pegado. */
export function keysOf(chunk) {
  const names = { "\x1b[A": "up", "\x1b[B": "down", "\x1bOA": "up", "\x1bOB": "down", "\x1b": "escape", "\r": "enter", "\n": "enter", "\x03": "interrupt", "\x7f": "erase", "\b": "erase" };
  return [...chunk.matchAll(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O[A-Z])?|[^\x1b]/gu)].map(([key]) => ({ name: names[key] ?? (key.length <= 2 && !/[\u0000-\u001f\u007f-\u009f]/.test(key) ? "char" : "other"), char: key }));
}

/** La pregunta que se está contestando, aunque la lista haya cambiado; null si ya no espera respuesta. */
const chosen = (state, model) => questionsOf(model).find((question) => keyOf(question) === state.selected) ?? null;

/** Lo que cambia una tecla: el estado que sigue y, si toca, `quit` o la respuesta que hay que guardar. */
export function press(state, key, model) {
  if (key.name === "interrupt") return { state, quit: true };
  const questions = questionsOf(model);
  const question = chosen(state, model);
  const next = (change) => ({ state: { ...state, notice: null, ...change } });
  const move = (index, length) => Math.min(Math.max(index + (key.name === "up" || key.char === "k" ? -1 : 1), 0), length - 1);
  const moving = ["up", "down"].includes(key.name) || (key.name === "char" && ["j", "k"].includes(key.char));
  if (state.mode === "list" || !question) {
    if (key.name === "escape" || key.char === "q") return { state, quit: true };
    if (!questions.length) return next({ mode: "list" });
    const index = Math.max(0, questions.findIndex((entry) => keyOf(entry) === state.selected));
    if (moving) return next({ mode: "list", selected: keyOf(questions[move(index, questions.length)]) });
    if (key.name === "enter") return next({ mode: "question", selected: keyOf(questions[index]), option: 0, marked: [], text: "", answer: null });
    return next({ mode: "list" });
  }
  // Las opciones y, detrás, contestar con palabras propias.
  const options = [...question.options.map((option) => option.label), null];
  if (state.mode === "question") {
    if (key.name === "escape" || key.char === "q") return next({ mode: "list" });
    if (moving) return next({ option: move(state.option, options.length) });
    const digit = /^[1-9]$/.test(key.char) && Number(key.char) <= options.length ? Number(key.char) - 1 : null;
    if (digit !== null) return next({ option: digit });
    const label = options[state.option];
    if (key.char === " " && question.multi_select && label !== null)
      return next({ marked: state.marked.includes(label) ? state.marked.filter((entry) => entry !== label) : [...state.marked, label] });
    if (key.name !== "enter") return next({});
    if (label === null) return next({ mode: "text" });
    // En el orden en que las da la pregunta, no en el que se marcaron.
    return next({ mode: "confirm", answer: { choice: question.multi_select ? options.filter((entry) => entry !== null && (state.marked.length ? state.marked.includes(entry) : entry === label)) : label } });
  }
  if (state.mode === "text") {
    if (key.name === "escape") return next({ mode: "question" });
    if (key.name === "erase") return next({ text: [...state.text].slice(0, -1).join("") });
    if (key.name === "char") return next({ text: state.text + key.char });
    if (key.name === "enter" && state.text.trim()) return next({ mode: "confirm", answer: { other: state.text.trim() } });
    return next({});
  }
  if (key.char === "s" || key.char === "S") return { ...next({ mode: "list" }), answer: { initiative: question.initiative, questionId: question.id, ...state.answer } };
  return key.name === "escape" || key.char === "n" || key.char === "N" ? next({ mode: state.answer?.other ? "text" : "question" }) : next({});
}

/* ---------- Pantalla ---------- */

/** Una fila de columnas fijas y una que se queda con lo que sobra (`null`), recortadas al ancho. */
function row(cells, width, mark) {
  const fixed = cells.reduce((sum, [, size]) => sum + (size ?? 0), 0) + 2 * (cells.length - 1);
  return cells.map(([text, size]) => { const room = size ?? Math.max(0, width - fixed); return clip(printable(text), room, mark).padEnd(room); }).join("  ").slice(0, width).trimEnd();
}

/** Lo gastado de una ventana del cupo: la barra y el tanto por ciento, en su color. */
function gauge(window, size, { paint, symbols }) {
  if (!window || !Number.isFinite(window.used_percent)) return "—".padEnd(size + 6);
  const used = Math.min(100, Math.max(0, window.used_percent));
  const full = Math.round((used / 100) * size);
  return `${paint(used >= 90 ? "red" : used >= 70 ? "yellow" : "green", symbols.full.repeat(full))}${paint("dim", symbols.empty.repeat(size - full))} ${`${Math.round(used)} %`.padStart(5)}`;
}

/** Las secciones de la pantalla principal: su título y sus filas. */
function sections(model, state, ui, width, now) {
  const { paint, symbols } = ui;
  const questions = questionsOf(model);
  const selected = Math.max(0, questions.findIndex((question) => keyOf(question) === state.selected));
  const line = (cells) => `  ${row(cells, width - 2, symbols.clip)}`;
  const wide = width >= 100;
  // Tan ancha como el nombre más largo, para que quepa cuándo vuelve cada cupo.
  const names = Math.min(wide ? 28 : 20, Math.max(0, ...model.accounts.map((account) => printable(account.account).length)));
  // De qué cuenta gasta cada agente no se recorta: cede sitio el objetivo y, en una terminal estrecha, el tiempo (CU3, 1.7.4).
  const spends = (agent) => agent.account ?? t("sin identificar");
  const accountWidth = Math.max(0, ...model.agents.map((agent) => printable(spends(agent)).length));
  const roomy = width >= 60;
  const list = [
    { title: questions.length ? waiting(questions.length) : t("Ninguna pregunta espera tu respuesta"), focus: selected,
      rows: questions.map((question, index) => {
        const text = row([[question.header ?? question.id, 14], [question.question, null], ...(wide ? [[question.initiative, 22]] : [])], width - 2, symbols.clip);
        return index === selected ? `${symbols.select} ${paint("bold", text)}` : `  ${text}`;
      }) },
    { title: model.agents.length ? t`${plural(model.agents.length, t("agente"))} ${either(model.agents.length === 1, "trabaja", "trabajan")} ahora` : t("Ningún agente trabaja ahora"),
      rows: model.agents.map((agent) => line([[agent.role ?? t("agente"), roomy ? 12 : 9], [spends(agent), accountWidth], [[agent.target, agent.objective].filter(Boolean).join(" · "), null],
        ...(wide ? [[[agent.provider, agent.model].filter(Boolean).join(" "), 26]] : []), ...(roomy ? [[agent.stale ? t("sin señal") : lasting(agent.since, now), 9]] : [])])) },
  ];
  if (model.accounts.length) list.push({ title: t("Lo gastado de tu cupo"), rows: model.accounts.map((account) => {
    const window = (minutes) => account.limits?.windows.find((entry) => entry.minutes === minutes) ?? null;
    const size = wide ? 16 : 8;
    const short = window(300);
    const back = short?.resets_at && !short.renewed ? t`vuelve ${renews(short.resets_at, now)}` : "";
    const name = clip(printable(account.account), names, symbols.clip).padEnd(names);
    if (!account.limits) return `${account.principal ? paint("green", symbols.bullet) : " "} ${name}  ${paint("dim", clip(printable(account.limits_problem?.why ?? t("sin datos todavía")), Math.max(0, width - names - 4), symbols.clip))}`;
    return t`${account.principal ? paint("green", symbols.bullet) : " "} ${name}  5 h ${gauge(short, size, ui)}  semana ${gauge(window(10_080), size, ui)}  ${clip(back, Math.max(0, width - names - 2 * size - 31), symbols.clip)}`.trimEnd();
  }) });
  const step = model.next;
  if (step) list.push({ title: t("Lo siguiente"), rows: [...wrap(step.for_owner ?? step.do ?? step.why ?? "", width - 2).map((text) => `  ${text}`), ...(step.command && (step.owner_decision || !step.for_owner) ? [`  ${paint("cyan", clip(printable(step.command), width - 2, symbols.clip))}`] : [])] });
  if (model.blockers.length) list.push({ title: t("Lo que bloquea"), rows: model.blockers.map((text) => `${paint("yellow", symbols.warn)} ${clip(printable(text), width - 2, symbols.clip)}`) });
  return list;
}

/** Las filas que caben de cada sección: una para cada una y el resto por turnos, desde la primera. */
function fit(list, room) {
  const given = list.map(() => 0);
  let left = room - list.length;
  for (let round = 0; left > 0 && round < room; round += 1) for (let index = 0; index < list.length && left > 0; index += 1)
    if (given[index] === round && list[index].rows.length > round) { given[index] += 1; left -= 1; }
  return given;
}

/** Una parte de `lines` que cabe en `room` con la línea `focus` a la vista. */
function scrolled(lines, focus, room) {
  const start = Math.min(Math.max(0, focus - room + (room > 1 ? 2 : 1)), Math.max(0, lines.length - room));
  return lines.slice(start, start + room);
}

function questionLines(question, state, { paint, symbols }, width) {
  const lines = [paint("bold", clip(printable(`${question.header ?? question.id} · ${question.initiative}`), width, symbols.clip)), "", ...wrap(question.question, width), ""];
  const info = [[t("hace falta antes de"), question.needed_before], [t("afecta a"), (question.affects ?? []).join(", ")]].filter(([, value]) => value);
  if (info.length) lines.push(...info.map(([name, value]) => paint("dim", clip(printable(`${name}: ${value}`), width, symbols.clip))), "");
  if (state.mode === "text") return { lines: [...lines, t("Tu respuesta:"), ...wrap(`${state.text}_`, width)], focus: Infinity };
  if (state.mode === "confirm") return { lines: [...lines, t("Vas a contestar:"), ...[state.answer.other ?? state.answer.choice].flat().flatMap((text) => wrap(text, width - 2).map((part) => `  ${paint("bold", part)}`)), "",
    ...wrap(t("Una respuesta guardada no se cambia. ¿La guardas? (s/n)"), width)], focus: Infinity };
  let focus = 0;
  [...question.options, { label: t("Contestar con mis palabras"), own: true }].forEach((option, index) => {
    const here = index === state.option;
    const mark = question.multi_select && !option.own ? `[${state.marked.includes(option.label) ? "x" : " "}] ` : "";
    const text = clip(printable(`${index + 1}. ${mark}${option.label}${option.label === question.recommended ? t(" (recomendada)") : ""}`), width - 2, symbols.clip);
    if (here) focus = lines.length;
    lines.push(here ? `${symbols.select} ${paint("bold", text)}` : `  ${text}`);
    if (option.description) lines.push(...wrap(option.description, width - 5).map((part) => `     ${paint("dim", part)}`));
    if (here) focus = Math.max(focus, lines.length - 1);
  });
  return { lines, focus };
}

/** Las líneas de la pantalla: nunca más de `rows`, ni más anchas que `columns`. */
export function frame(model, state, ui, { columns = 80, rows = 24, now = new Date() } = {}) {
  const width = Math.max(20, Math.min(columns, 140) - 1);
  const { paint, symbols } = ui;
  const right = `${model.progress.total && width >= 40 ? `${model.progress.closed}/${model.progress.total} units · ` : ""}${hour(now)}`;
  const name = Math.max(1, width - right.length - 8);
  const head = [`${paint("brand", "nilo")}  ${paint("bold", clip(printable(model.project), name, symbols.clip).padEnd(name))}  ${paint("dim", right)}`, ""];
  const question = state.mode === "list" ? null : chosen(state, model);
  const hints = !question ? [questionsOf(model).length ? t`${symbols.updown} elegir · Intro contestar · q salir` : t("q salir")]
    : { question: [t`${symbols.updown} elegir${either(question.multi_select, " · espacio marcar", "")} · Intro seguir · Esc volver`], text: [t("Intro seguir · Esc volver")], confirm: [t("s guardar · n volver")] }[state.mode];
  const foot = ["", state.notice ? paint(state.notice.ok ? "green" : "yellow", clip(printable(state.notice.text), width, symbols.clip)) : paint("dim", clip(hints.join(""), width, symbols.clip))];
  const room = Math.max(1, rows - head.length - foot.length);
  let body;
  if (question) { const { lines, focus } = questionLines(question, state, ui, width); body = scrolled(lines, Math.min(focus, lines.length - 1), room); }
  else {
    const list = sections(model, state, ui, width, now);
    const airy = room >= list.reduce((sum, section) => sum + 1 + section.rows.length, list.length - 1);
    const given = fit(list, room - (airy ? list.length - 1 : 0));
    body = list.flatMap((section, index) => {
      const hidden = section.rows.length - given[index];
      const rowsShown = given[index] ? scrolled(section.rows, section.focus ?? 0, given[index]) : [];
      return [...(airy && index ? [""] : []), `${paint("bold", clip(section.title, width - 12, symbols.clip))}${hidden > 0 ? paint("dim", t`  y ${hidden} más`) : ""}`, ...rowsShown];
    }).slice(0, room);
  }
  return [...head, ...body, ...Array(Math.max(0, room - body.length)).fill(""), ...foot].slice(0, rows);
}

/* ---------- La terminal ---------- */

// Otra pantalla, sin cursor y sin partir líneas; al salir, lo contrario y en orden inverso.
const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?7l";
const LEAVE = "\x1b[?7h\x1b[?25h\x1b[?1049l";

/** `nilo top`: hasta que el propietario sale. Pase lo que pase, la terminal queda como estaba. */
export function runTop(root, { ui, input = process.stdin, output = process.stdout, env = process.env, host = process, tickMs = TICK_MS, observe } = {}) {
  return new Promise((resolve, reject) => {
    let model = null; let state = INITIAL; let painted = null; let closed = false; let ticks = 0;
    let saving = false;
    let stopWatching = () => {}; let timer = null;
    const leave = () => { if (closed) return; closed = true; try { input.setRawMode?.(false); } catch { /* la terminal ya no está */ } output.write(LEAVE); };
    const finish = (error) => {
      leave(); clearInterval(timer); stopWatching();
      input.off("data", onData); input.off("end", onEnd); input.pause?.(); output.off("resize", onResize);
      host.off("exit", leave); for (const signal of SIGNALS) host.off(signal, onEnd);
      if (error) reject(error); else resolve();
    };
    const guarded = (work) => (...values) => { try { work(...values); } catch (error) { finish(error); } };
    const paint = () => {
      if (closed || !model) return;
      const text = frame(model, state, ui, { columns: output.columns || 80, rows: output.rows || 24 }).map((line) => `${line}\x1b[K`).join("\r\n");
      // Sin nada nuevo que enseñar no se escribe: ni parpadea ni gasta.
      if (text !== painted) { painted = text; output.write(`\x1b[H${text}\x1b[J`); }
    };
    /** Una lectura que no se solapa consigo misma: lo que cambia mientras lee se lee una vez más al acabar. */
    const reader = (load) => {
      let running = null; let again = false;
      const run = async () => {
        do {
          again = false;
          try { model = { ...NO_PLAN, ...model, ...await load() }; if (state.stuck) state = { ...state, stuck: false, notice: null }; }
          // Un fichero a medio escribir se vuelve a leer con el aviso siguiente: se dice y se conserva lo último.
          catch (error) { if (!model) throw error; state = { ...state, stuck: true, notice: { ok: false, text: t`No se pudo leer el proyecto: ${error.message}` } }; }
          if (state.mode !== "list" && !saving && !chosen(state, model)) state = { ...state, mode: "list", notice: { ok: true, text: t("Esa pregunta ya se ha contestado.") } };
          paint();
        } while (again && !closed);
      };
      return () => { if (running) again = true; else running = run().finally(() => { running = null; }); return running; };
    };
    const readings = [reader(() => readNow(root, { env })), reader(() => livePlan(root))];
    const read = async () => { await readings[0](); readings[1]().catch(finish); };
    const save = async (answer) => {
      saving = true;
      try { await answerHumanGate({ project: root, ...answer }); state = { ...state, notice: { ok: true, text: t`Respuesta guardada: ${answer.questionId}` } }; }
      catch (error) { state = { ...state, notice: { ok: false, text: error.message } }; }
      saving = false;
      await read();
    };
    const onData = guarded((chunk) => {
      if (!model) { if (keysOf(String(chunk)).some((key) => key.name === "interrupt" || key.char === "q")) finish(); return; }
      for (const key of keysOf(String(chunk))) {
        const before = state.mode;
        const step = press(state, key, model);
        state = step.state;
        if (step.quit) { finish(); return; }
        if (step.answer) save(step.answer).catch(finish);
        // Lo que venga pegado detrás no puede confirmar una respuesta que no se ha leído.
        if (state.mode === "confirm" && before !== "confirm") break;
      }
      paint();
    });
    const onResize = guarded(() => { painted = null; paint(); });
    const onEnd = () => finish();
    host.once("exit", leave);
    for (const signal of SIGNALS) host.once(signal, onEnd);
    try {
      output.write(ENTER);
      input.setRawMode?.(true);
      input.setEncoding?.("utf8");
      input.on("data", onData); input.once("end", onEnd); input.resume?.();
      output.on("resize", onResize);
      stopWatching = watchState(root, { onChange: () => { read().catch(finish); }, debounceMs: DEBOUNCE_MS, ...(observe ? { observe } : {}),
        // Sin observador se compara cada pocos segundos: se dice, y no se cierra la pantalla por eso.
        onPolling: (problem) => { state = { ...state, notice: { ok: false, text: describePolling(problem) } }; paint(); } });
      timer = setInterval(guarded(() => { ticks += 1; if (ticks % REREAD_TICKS === 0) read().catch(finish); else paint(); }), tickMs);
      read().catch(finish);
    } catch (error) { finish(error); }
  });
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/* ---------- `nilo` a solas ---------- */

/** El proyecto en unas pocas líneas, y las órdenes que siguen. */
export function homeBlocks(model, now = new Date()) {
  const { progress, agents, gate, next } = model;
  return [{ title: model.project },
    { pairs: [[t("avance"), progress.total ? t`${progress.closed} de ${progress.total} units` : t("todavía sin trabajo planificado")],
      [t("trabajando ahora"), agents.length ? agents.slice(0, 3).map((agent) => [agent.role, agent.target, lasting(agent.since, now)].filter(Boolean).join(" ")).join(", ") + (agents.length > 3 ? t` y ${agents.length - 3} más` : "") : t("nadie")],
      [t("lo siguiente"), next?.for_owner ?? next?.do]] },
    gate.pending ? { status: "warn", text: waiting(gate.pending), command: "nilo top" } : null,
    { title: t("Para seguir") }, { pairs: [["nilo top", t("todo esto en vivo, y contestar desde aquí")], ["nilo view", t("lo mismo en el navegador")], ["nilo help", t("lo demás que puedes hacer")]] }];
}

/** Fuera de un proyecto: cómo empezar. */
export const OUTSIDE = Object.freeze([{ text: t("Esta carpeta aún no está preparada para trabajar con Nilo.") }, { title: t("Para empezar") },
  { pairs: [["nilo setup", t("prepararla, paso a paso")], ["nilo help", t("lo demás que puedes hacer")]] }]);
