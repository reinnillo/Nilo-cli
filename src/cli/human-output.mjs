import { render } from "#core/terminal";
import { either, locale, t } from "#core/texts";
import { terminalBlocks } from "#autonomy/terminal-blocks";
import { LIMIT_SOURCES } from "#runtime/account-limits";

/**
 * Salida de la CLI para personas (TR3, 1.7.3): la equivalente de
 * `agent-output.mjs` para quien escribe en su terminal.
 *
 * Hasta 1.7.2 una orden escrita a mano contestaba el mismo JSON que lee un
 * script. Aquí cada comando que más se usa a mano tiene su forma —qué pasó, lo
 * importante y la orden que sigue— y los demás, una vista general de clave y
 * valor. Los errores y los avisos no dependen de la forma: se recogen del valor
 * y salen siempre enteros. Todo lo demás sigue en `--json`, y la última línea
 * lo dice.
 */

const DAY_MS = 86_400_000;

/** Un instante en palabras y en la hora de la máquina: `hoy 15:00`, `mañana 09:10`, `23 dic 15:00`. */
export function when(iso, now = new Date()) {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return String(iso ?? "");
  const time = date.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const midnight = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((midnight(date) - midnight(now)) / DAY_MS);
  const day = { "-1": t("ayer"), 0: t("hoy"), 1: t("mañana") }[days]
    ?? date.toLocaleDateString(locale(), { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${day} ${time}`;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** Lo que la memoria acertó en un mes y lo que cambió para acertar más (ME6, 1.8.2). */
const learnedMonth = (month) => [month.opened ? t`de ${plural(month.opened, t("nota abierta"), t("notas abiertas"))}, ${month.given} ya estaban delante` : t("ningún agente tuvo que abrir una nota"),
  month.empty ? t`${plural(month.empty, t("búsqueda"), t("búsquedas"))} sin resultado` : null].filter(Boolean).join(" · ");
const learnedChange = ({ kind, value }) => (kind === "signal" ? t`también la llama «${value}»` : kind === "page" ? t`ahora va en la página ${value}` : t`su página, ${value}, llega siempre`);
const some = (list) => (Array.isArray(list) && list.length ? list : null);
const NOTICES = Object.freeze({ questions: t("las preguntas que esperan tu decisión"), endings: t("lo que termina mientras no estás"), accounts: t("las cuentas sin cupo o sin sesión") });
const noticeLine = (notify) => {
  const chosen = Object.keys(NOTICES).filter((kind) => notify?.[kind]);
  return !notify ? null : { status: "info", text: chosen.length ? t`Nilo te escribe por ${chosen.map((kind) => NOTICES[kind]).join(", ")}${either(notify.brief, ", sin enseñar el contenido en el aviso", "")}` : t("Nilo no te escribe si no le hablas") };
};
/** Los primeros de una lista, y cuántos quedan sin enseñar. */
const first = (list, count = 10) => [...list.slice(0, count), ...(list.length > count ? [t`y ${list.length - count} más`] : [])];

/** El código que autoriza un navegador, y qué se hace con él (IW1, 1.8.0). */
const allowCode = ({ code, expires_at: expires }) => [{ status: "info", text: t`Para contestar desde la página, escribe en ella este código: ${code}` }, t`Vale una sola vez, hasta ${when(expires)}, y sólo para la página de este proyecto.`];

const scalar = (value) => value === null || ["string", "number", "boolean"].includes(typeof value);
const label = (key) => key.replaceAll("_", " ");
const said = (value) => (value === true ? t("sí") : value === false ? "no" : /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(String(value)) ? when(value) : String(value));

/** Un error o un aviso en una frase, venga como texto o como objeto. */
const sentence = (entry) => (scalar(entry) ? String(entry) : [entry.code, entry.message ?? entry.detail ?? entry.why ?? entry.reason ?? JSON.stringify(entry)].filter(Boolean).join(": "));

const PROBLEM_KEYS = Object.freeze({ errors: "fail", error: "fail", problems: "fail", warnings: "warn", warning: "warn", model_warnings: "warn", token_warnings: "warn" });

/** Todos los errores y avisos del valor, a cualquier altura y enteros: ninguna forma puede perder uno. */
function problems(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => problems(entry, depth + 1));
  return Object.entries(value).flatMap(([key, entry]) => {
    const status = PROBLEM_KEYS[key];
    if (!status) return problems(entry, depth + 1);
    const list = Array.isArray(entry) ? entry : entry === null || entry === false || entry === "" ? [] : [entry];
    return list.map((problem) => ({ status, text: sentence(problem), ...(problem?.command ? { command: problem.command } : {}) }));
  });
}

/** El mismo aviso puede estar en el valor y en su recibo: se dice una vez. */
const unique = (list) => [...new Map(list.map((entry) => [entry.text, entry])).values()];

/** Lo que vale la pena de una lista de objetos: hasta cuatro columnas de valores sueltos, con el id y el título delante. */
function objectsTable(list) {
  const keys = [...new Set(list.flatMap((entry) => Object.keys(entry).filter((key) => scalar(entry[key]) && entry[key] !== null && !PROBLEM_KEYS[key])))];
  const rank = (key) => { const at = ["id", "name", "title", "status", "state", "do", "why"].indexOf(key); return at < 0 ? 50 : at; };
  const columns = keys.sort((left, right) => rank(left) - rank(right)).slice(0, 4);
  return { table: { columns: columns.map(label), rows: list.slice(0, 20).map((entry) => columns.map((key) => said(entry[key] ?? ""))) } };
}

/** La vista general: los valores sueltos, y de lo que tiene dentro, su contenido hasta dos niveles. */
function general(value, depth = 0) {
  if (scalar(value)) return [said(value)];
  if (Array.isArray(value)) return !value.length ? [t("(nada)")] : value.every(scalar) ? [{ list: first(value.map(said), 20) }] : [objectsTable(value), value.length > 20 ? t`y ${value.length - 20} más` : null];
  const entries = Object.entries(value).filter(([key, entry]) => !PROBLEM_KEYS[key] && entry !== null && entry !== undefined);
  const simple = entries.filter(([, entry]) => scalar(entry) || (Array.isArray(entry) && entry.every(scalar)));
  const nested = entries.filter((entry) => !simple.includes(entry));
  const brief = (entry) => (Array.isArray(entry) ? plural(entry.length, "elemento") : plural(Object.keys(entry).length, t("campo")));
  return [{ pairs: [...simple.map(([key, entry]) => [label(key), Array.isArray(entry) ? entry.map(said).join(", ") || t("ninguno") : said(entry)]),
    ...(depth >= 2 ? nested.map(([key, entry]) => [label(key), brief(entry)]) : [])] },
  ...(depth >= 2 ? [] : nested.flatMap(([key, entry]) => (Object.keys(entry).length ? [{ title: label(key) }, ...general(entry, depth + 1)] : [])))];
}

/** Quién ejecuta un rol, en palabras; una CLI o una cuenta concretas ya se dicen solas. */
const EXECUTOR = Object.freeze({ principal: t("la sesión"), other: t("la otra IA"), shared: t("la que más cupo tenga") });

const autonomyLine = (autonomy) => ({ status: autonomy?.active ? "ok" : "info", text: autonomy?.active
  ? t`Autonomía encendida: ${autonomy.initiatives.join(", ")}` : autonomy?.why ?? t("Autonomía apagada") });

/** Un bloqueo de `next`: su detalle entero y la orden que lo quita. */
const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const blockerLine = (blocker) => ({ status: "warn", text: sentence(blocker), command: blocker.command });

const nextStep = (step) => (step ? [{ title: t("Lo siguiente") }, step.do, step.why ? { text: step.why, color: "dim" } : null, step.command ? { next: step.command } : null] : []);

/** Los titulares de unas notas de versión en Markdown: la negrita que abre cada punto. */
export const headlines = (notes) => [...String(notes).matchAll(/^- \*\*(.+?)\*\*/gm)].map((match) => match[1].replace(/[.:]$/, ""));

/** Lo gastado de una ventana del cupo y cuándo vuelve; sin lectura, se dice. */
function spent(limits, minutes) {
  const window = limits.windows.find((entry) => entry.minutes === minutes);
  if (!window) return t("sin dato");
  return window.renewed ? t("ya se renovó") : `${Math.round(window.used_percent)} %${window.resets_at ? t`, vuelve ${when(window.resets_at)}` : ""}`;
}

/** Lo que se vio al mirar las cuentas que reciben agentes (CU4, 1.7.4): cuál puede ya y qué le falta a la que no. */
const checkedAccounts = (checked = []) => checked.flatMap(({ account, ready, waits, why, command }) => [
  { status: ready ? "ok" : waits ? "info" : "warn", text: ready ? t`${account} puede trabajar ya` : t`${account} no puede ahora: ${why}` },
  command ? { next: command, text: t("Para arreglarlo:") } : null]);

const FORMS = Object.freeze({
  upgrade: (value) => {
    const changes = (value.actions ?? []).filter((action) => action.action !== "noop");
    const files = changes.length ? [{ list: first(changes.map((action) => `${action.action === "create" ? t("nuevo") : action.action === "delete" ? t("se quita") : t("cambia")} ${action.path}`)) }] : [];
    if (!value.applied) {
      return [{ title: t`Poner al día ${value.project}` }, changes.length ? t`${plural(changes.length, t("fichero"))} por escribir; ${(value.actions?.length ?? 0) - changes.length} ya están al día.` : t("Los ficheros ya están al día."),
        ...files, { next: "nilo upgrade --apply", text: t("Nada se ha escrito todavía. Para aplicarlo, con copia de seguridad:") }];
    }
    return [{ status: "ok", text: value.idempotent ? t`${value.project} ya estaba al día` : t`${value.project} está al día: ${plural(changes.length, t("fichero escrito"), t("ficheros escritos"))}` },
      ...files, { pairs: [[t("copia de seguridad"), value.backup], [t("agente"), value.agent_integration?.status]] }, value.codex_approval ? { status: "warn", text: value.codex_approval } : null, { next: "nilo validate", text: t("Para comprobarlo:") }];
  },
  update: (value) => {
    if (value.applied) {
      return [{ status: "ok", text: t`El programa ya es Nilo ${value.installed}` }, ...(value.notes ? [{ title: t("Qué trae") }, { list: first(headlines(value.notes)) }] : []),
        ...(some(value.projects) ? [{ title: t("Tus proyectos, por poner al día") }, ...value.projects.map((project) => ({ status: "warn",
          text: t`${project.root}: sigue en la versión ${project.version}`, command: project.apply }))] : [])];
    }
    return value.update_available ? [{ status: "warn", text: t`Hay una versión nueva del programa: ${value.latest} (tienes ${value.current})` }, { next: "nilo update --apply" }]
      : [{ status: "ok", text: value.detail ?? t`El programa está al día: Nilo ${value.current ?? value.latest} es la última versión` }];
  },
  language: ({ language, name, source, changed, available }) => [{ status: changed ? "ok" : "info", text: changed ? t`Desde ahora Nilo te habla en ${name}` : t`Nilo te habla en ${name}` },
    changed ? null : { chosen: t("Lo elegiste tú."), system: t("Es el idioma de este equipo."), environment: t("Lo dice NILO_LANG."), earlier: t("Este equipo ya usaba Nilo cuando sólo hablaba español.") }[source],
    changed ? null : { next: `nilo language ${available.find((id) => id !== language)}`, text: t("Para cambiarlo:") }],
  improve: (value) => [{ title: t("Ayudar a mejorar Nilo") }, { status: value.status === "accepted" ? "ok" : "info", text: value.why },
    value.receiver ? { text: t`Lo recibe ${value.receiver.name}. Qué hace con ello: ${value.receiver.notice}`, color: "dim" } : null,
    ...(value.shipment ? [{ title: value.sent ? t("Lo que ha salido") : t("El envío") }, { text: JSON.stringify(value.shipment, null, 2) }] : []),
    ...(value.last_sent ? [{ title: t`El último que salió, ${when(value.last_sent.at)}` }, { text: JSON.stringify(value.last_sent.shipment, null, 2) }] : []),
    ["unanswered", "later"].includes(value.status) && value.shipment ? { next: "nilo improve --yes", text: t("Para aceptarlo (o --decline para que no se pregunte más):") } : null],
  "account:list": ({ accounts, terminals }) => {
    const shown = accounts.filter((account) => account.credential !== "session" || account.principal || account.this_terminal || account.projects.length);
    const unread = shown.filter((account) => !account.limits && !account.limits_problem).map((account) => account.account);
    return [{ title: t("Tus cuentas en esta máquina") },
      { table: { columns: [t("cuenta"), "", t("entra con"), t("caduca"), t("proyectos")], rows: shown.map((account) => [account.account, [account.principal && "principal", account.this_terminal && t("esta terminal")].filter(Boolean).join(", "),
        { token: t("token de un año"), folder: t("su carpeta"), session: t("la sesión de su CLI") }[account.credential] ?? t("sin conectar"), account.expires_at ? t`${account.expires_at} (${account.days_left} días)` : account.credential === "token" ? t("sin fecha") : "", account.projects.length || ""]) } },
      shown.some((account) => account.limits) ? { title: t("Lo que llevan gastado de su cupo") } : null,
      { table: { columns: [t("cuenta"), t("5 horas"), t("semana"), t("leído")], rows: shown.filter((account) => account.limits).map((account) => [account.account, spent(account.limits, 300), spent(account.limits, 10_080), `${when(account.limits.at)}${LIMIT_SOURCES[account.limits.source] ? `, ${LIMIT_SOURCES[account.limits.source]}` : ""}`]) } },
      unread.length ? { status: "info", text: t`Aún sin lectura de su cupo: ${unread.join(", ")}` } : null,
      ...shown.filter((account) => account.limits_problem).map((account) => ({ status: "info", text: `${account.account}: ${account.limits ? t("no se pudo volver a leer su cupo") : t("no se sabe su cupo")} (${when(account.limits_problem.at)}): ${account.limits_problem.why}` })),
      ...(terminals && terminals.shells.some((entry) => entry.ready === false) ? [{ status: "warn", text: t`Una terminal nueva (${terminals.shells.filter((entry) => entry.ready === false).map((entry) => entry.terminal).join(", ")}) no carga ${terminals.accounts.join(", ")}: su perfil no tiene la línea` }, { next: terminals.command, text: t("Para que Nilo la ponga:") }] : []),
      accounts.some((account) => account.credential === "token" || account.credential === "folder") ? { next: t("nilo account:use NOMBRE"), text: t("Para cambiar de cuenta:") } : { next: "nilo account:connect", text: t("Si tienes otra cuenta, conéctala con el nombre corto que quieras:") }];
  },
  "account:connect": (value) => [{ status: value.checked === false ? "warn" : "ok", text: { connected: t`${value.account} está conectada`, renewed: t`${value.account} está renovada`, dated: t`Fecha de ${value.account} anotada` }[value.status] },
    { pairs: [[t("caduca"), value.expires_at], [t("carpeta"), value.folder]] }, value.note ?? null, value.next ? { next: value.next, text: t("Para trabajar con ella:") } : null],
  "account:use": (value) => value.terminals === "off" ? [value.removed.length ? { status: "ok", text: t`Tus terminales nuevas vuelven a entrar con la sesión de su CLI. Nilo quitó su línea de ${value.removed.join(", ")}` } : { status: "info", text: t("Nilo no tenía ninguna línea en el perfil de tus terminales") },
    ...(value.kept.length ? [{ status: "warn", text: t`En ${value.kept.join(", ")} hay una línea que pusiste tú y carga la cuenta: quítala si ya no la quieres` }] : []), ...(value.problems ?? []).map((text) => ({ status: "warn", text }))]
    : [{ status: value.applied ? "ok" : "info", text: `${value.applied ? t("Ahora") : t("Con esto,")} ${value.account} ${value.project ? t`${either(value.applied, "es", "sería")} la cuenta de ${value.project}` : t`${either(value.applied, "es", "sería")} tu cuenta principal`}` },
    value.changed.length && !value.project ? { title: value.applied ? plural(value.changed.length, t("proyecto cambiado"), t("proyectos cambiados")) : plural(value.changed.length, t("proyecto por cambiar"), t("proyectos por cambiar")) } : null,
    value.changed.length && !value.project ? { list: value.changed.map((entry) => entry.root) } : null,
    value.kept ? { title: t("Siguen con otra cuenta") } : null, value.kept ? { list: value.kept.map((entry) => `${entry.root} (${entry.account})`) } : null,
    ...(value.terminal && value.applied ? terminalBlocks(value.terminal, value.account) : []),
    value.applied ? value.note : { next: `nilo account:use ${value.account}${value.project ? ` --project ${JSON.stringify(value.project)}` : ""}`, text: t("Nada ha cambiado todavía. Para hacerlo:") }],
  "account:share": (value) => (value.accounts.length ? [{ status: "ok", text: t`Nilo reparte los agentes entre ${plural(value.accounts.length, t("cuenta"))}` }, { list: value.accounts },
    t("Cada agente va a la que tiene más margen en ese momento, y cada encargo guarda por qué."),
    ...checkedAccounts(value.checked),
    value.fixed ? { title: t("Estos agentes los tienes fijados y no entran") } : null, ...(value.fixed ?? []).flatMap(({ role, risk, executor, commands }) => [t`${role}${risk ? t`, riesgo ${{ low: t("bajo"), medium: t("medio"), high: t("alto") }[risk]}` : ""}: va a ${executor}. Para soltarlo:`,
      ...commands.map((command) => ({ next: command }))])]
    : [{ status: "info", text: t("Nilo no reparte los agentes entre tus cuentas") }, { next: "nilo account:share --all", text: t("Para que lo haga, con todas o con las que nombres:") }]),
  "account:remove": (value) => [{ status: value.removed ? "ok" : "info", text: `${value.account} ${value.removed ? t("ya no está en Nilo") : t("se quitaría de Nilo")}` }, { pairs: [[t("carpeta"), value.folder]] }, value.note],
  "chat:connect": (value) => value.status === "managed" ? [{ status: "ok", text: value.removed ? t`${value.removed} ya no puede entrar` : t("Ese código autoriza un navegador más") }, { pairs: [[t("dirección"), value.account], [t("autorizados"), value.browsers]] }] : [{ status: "ok", text: t`${value.name} está conectado: ya puedes escribirle a Nilo` }, { pairs: [[t("te escribe"), value.account], [t("obedece a"), value.owner], [t("proyectos"), value.projects.join(", ")]] },
    value.next ? { next: value.next, text: t("Falta abrir un proyecto. En su carpeta:") } : null],
  "chat:project": (value) => value.all ? [some(value.opened) ? { status: "ok", text: t`Abiertos al chat: ${value.opened.length}` } : { status: "info", text: some(value.would_open) ? t("No he abierto ninguno") : t("No he abierto ninguno más al chat") },
    some(value.would_open) ? { title: t("Abriría") } : null, some(value.would_open) ? { list: value.would_open } : null, some(value.projects) ? { title: t("Se alcanzan desde el chat") } : null, some(value.projects) ? { list: value.projects } : null,
    value.next ? { next: value.next, text: t("Para abrirlos todos:") } : { next: "nilo chat:project --deny", text: t("Para cerrar uno, en su carpeta:") }, value.note] : [value.open ? { status: "ok", text: t`${value.project} está abierto al chat` } : { status: "info", text: t`${value.project} no se alcanza desde el chat` },
    some(value.show) ? { title: t("Además del proyecto, el agente ve") } : null, some(value.show) ? { list: value.show } : null,
    value.secrets ? { status: "warn", text: t("Los programas del proyecto leen ahí sus ficheros con claves. Para taparlos: nilo chat:project --no-secrets") } : null, value.open ? null : { next: "nilo chat:project --allow", text: t("Para abrirlo:") }],
  "chat:notify": (value) => [noticeLine(value), { next: "nilo chat:notify --only questions", text: t("Para elegir (questions, endings, accounts), por ejemplo sólo las preguntas:") }],
  "chat:open": (value) => (value.opened ? [{ status: "ok", text: t("La conversación vuelve al chat") }] : value.opened === null ? [{ status: "info", text: t("No he abierto ninguna") }]
    : [{ title: t`Conversaciones del chat en ${value.project}` }, { list: (value.conversations ?? []).map((entry) => `${entry.id} · ${entry.title}`) }, { next: "nilo chat:open ID", text: t("Abre una en tu terminal") }]),
  view: (value) => (value.file ? [{ status: "ok", text: t("La copia está guardada") }, { pairs: [[t("fichero"), value.file], [t("ficheros de Nilo dentro"), t`${value.embedded} de ${value.files}`]] }] : [{ status: value.stopped === false ? "info" : "ok", text: value.stopped === undefined ? t("La página está abierta") : value.stopped ? t("La página se cerró") : value.reason }, { pairs: [[t("dirección"), value.stopped ? null : value.url]] },
    value.notice ? { status: "warn", text: value.notice } : null, value.remote, ...(value.allow ? allowCode(value.allow) : []), value.stop ? { next: "nilo view --stop", text: t("Para cerrarla:") } : null]),
  "view:allow": (value) => [...allowCode(value), value.url ? { pairs: [[t("dirección"), value.url]] } : { next: "nilo view", text: t("La página no está abierta. Para abrirla:") }],
  "view:browsers": (value) => (some(value.browsers) ? [{ title: t("Navegadores que pueden contestar por ti en este proyecto") }, { list: value.browsers.map((browser) => t`${browser.id} · ${browser.name} · desde ${when(browser.paired_at)}`) }, { next: "nilo view:revoke ID", text: t("Para dejar de autorizar uno (sin ID, todos):") }]
    : [{ status: "info", text: t("Ningún navegador puede contestar por ti en este proyecto") }, { next: "nilo view:allow", text: t("Para autorizar uno:") }]),
  "view:revoke": (value) => [{ status: some(value.revoked) ? "ok" : "info", text: some(value.revoked) ? t`Ya no autorizados: ${value.revoked.length}` : t("No había ninguno autorizado") }],
  "chat:status": (value) => (!value.connected ? [{ status: "info", text: t("No hay ningún canal conectado") }, { next: value.next, text: t("Para hablar con Nilo desde tu celular:") }]
    : [value.listening ? { status: "ok", text: t`Nilo escucha desde ${when(value.since)}` } : { status: "warn", text: t`Nilo no escucha: ${value.why}` },
      ...value.channels.flatMap((channel) => [{ title: channel.name }, channel.problem ? { status: "warn", text: t`No contesta desde ${when(channel.problem.since)}: ${channel.problem.why}` } : null,
        channel.silent ? { status: "warn", text: t`Hace más de ${channel.silent} horas que no escribes ahí, y ese chat no deja escribirte hasta que lo hagas: lo pendiente espera` } : null,
        { pairs: [[t("te escribe"), channel.account], [t("obedece a"), channel.owner], [t("último contacto"), channel.last_contact_at && when(channel.last_contact_at)], [t("mensajes de otros, ignorados"), channel.ignored || null], [t("por enviar"), channel.waiting || null], [t("no se pudo enviar"), channel.undelivered?.why]] }, ...Object.entries(channel.unread ?? {}).map(([project, why]) => ({ status: "warn", text: t`No pude mirar ${project} para avisarte: ${why}` }))]),
      noticeLine(value.notify),
      { title: t("Proyectos abiertos al chat") }, some(value.projects) ? { list: value.projects } : { next: "nilo chat:project --allow", text: t("Ninguno. En la carpeta de uno:") }]),
  "human-gate:list": (value) => [value.pending ? { title: plural(value.pending, t("pregunta espera tu respuesta"), t("preguntas esperan tu respuesta")) } : { status: "ok", text: t("Ninguna pregunta espera tu respuesta") },
    ...(value.initiatives ?? []).flatMap((initiative) => [{ title: initiative.initiative_id },
      ...initiative.questions.flatMap((question) => [`${question.id} · ${question.question}`,
        { pairs: [[t("hace falta antes de"), question.needed_before], [t("afecta a"), (question.affects ?? []).join?.(", ")]] }]),
      { next: `nilo human-gate:answer --initiative ${initiative.initiative_id} --question ${initiative.questions[0]?.id} --choice ${t("OPCION")}` }])],
  "wake:runs": (value) => (some(value.wakes) ? [{ title: t("Últimos despertares") }, { table: { columns: [t("cuándo"), t("resultado"), t("motivo")],
    rows: value.wakes.map((wake) => [when(wake.at), { launched: t("lanzó"), failed: t("falló"), skipped: t("nada") }[wake.outcome] ?? wake.outcome, wake.why ?? wake.reason]) } }]
    : [t("Nilo no ha despertado todavía en esta máquina.")]),
  "autonomy:status": (value) => (value.installed ? [{ title: t`Autonomía en esta máquina (${either(value.type === "pc", "PC", "servidor")})` },
    { status: value.timer?.installed ? "ok" : "warn", text: value.timer?.installed ? t`El temporizador despierta a Nilo cada ${value.timer.interval_minutes} min` : t("El temporizador no está instalado") },
    value.disabled ? { status: "warn", text: value.disabled.why } : null,
    ...value.projects.flatMap((project) => [{ title: project.root }, autonomyLine(project.autonomy), { pairs: [[t("cuenta"), project.account], [t("inspección diaria"), said(Boolean(project.inspection?.enabled))],
      [t("trabajando ahora"), project.unattended?.session_id], [t("última sesión"), project.last_unattended ? [project.last_unattended.status, project.last_unattended.finished_at && when(project.last_unattended.finished_at)].filter(Boolean).join(", ") : null]] },
    project.token?.warn ? { status: "warn", text: project.token.why } : null])]
    : [autonomyLine(value.autonomy), { text: t("Esta máquina no tiene proyectos registrados.") }, { next: value.install, text: t("Para que Nilo trabaje solo:") }]),
  // Tras cambiarlo se enseña cómo queda (PF1, 1.7.3).
  "profile:set": (value) => [{ status: "ok", text: value.changed ? t`Perfil ${value.changed} cambiado` : t("Perfil del proyecto cambiado") }, ...(value.warnings ?? []).map((text) => ({ status: "warn", text })),
    ...checkedAccounts(value.checked), value.note ?? null, ...FORMS["profile:show"](value)],
  "profile:advice": (value) => {
    const RISKS = { low: t("bajo"), medium: t("medio"), high: t("alto") };
    const compared = value.compared ?? [];
    const rows = compared.flatMap((row) => row.configurations.map((entry) => [row.role, row.provider, RISKS[row.risk], `${entry.model} · ${entry.effort ?? "—"}${entry.current ? t(" (ahora)") : ""}`, entry.units, entry.tokens.toLocaleString(locale()), entry.returns.toFixed(1).replace(".", ",")]));
    return [{ status: value.status === "proposals" ? "info" : "ok", text: upper(value.why ?? "") },
      ...compared.filter((row) => ["propose", "heavier-model"].includes(row.verdict)).flatMap((row) => [{ title: t`${row.role}, riesgo ${RISKS[row.risk]}` }, upper(row.why), row.verdict === "propose" ? { next: row.command, text: t("Para aceptarlo:") } : null]),
      rows.length ? { title: t`Lo medido en ${value.days} días` } : null,
      rows.length ? { table: { columns: [t("agente"), t("proveedor"), t("riesgo"), t("modelo"), t("tareas"), t("tokens por tarea"), t("vueltas")], rows } } : null];
  },
  "profile:create": (value) => [{ status: "ok", text: t`Perfil ${value.name} creado a partir de ${value.base}` }, value.where === "machine" ? t("Sirve en todos tus proyectos de esta máquina.") : t("Sirve en este proyecto."),
    { next: value.next?.change, text: t("Para cambiarlo, por ejemplo:") }, { next: value.next?.use, text: t("Para usarlo en este proyecto:") }],
  "profile:delete": (value) => [{ status: "ok", text: t`Perfil ${value.name} borrado` }, value.note ?? null],
  "profile:show": (value) => {
    const providers = Object.keys(value.matrix ?? {});
    const cell = (role, provider) => { const own = value.matrix[provider][role]; return own ? `${own.model ?? t("el de la sesión")} · ${own.effort ?? "—"}${own.source?.model === "owner" || own.source?.effort === "owner" ? " *" : ""}` : ""; };
    const roles = [...new Set(providers.flatMap((provider) => Object.keys(value.matrix[provider])))];
    const adjusted = Object.keys(value.overrides ?? {});
    const RISKS = { low: t("bajo"), medium: t("medio"), high: t("alto") };
    const byRisk = Object.entries(value.by_risk ?? {}).flatMap(([provider, changes]) => Object.entries(changes).map(([role, tiers]) => [role, provider, ...Object.keys(RISKS).map((tier) => (tiers[tier] ? `${tiers[tier].model ?? t("el de la sesión")} · ${tiers[tier].effort ?? "—"}` : cell(role, provider)))]));
    return [{ title: t`Perfil ${value.profile}${value.profile_base ? t`, que parte de ${value.profile_base}` : ""}` }, value.profile_source ?? null,
      { table: { columns: [t("agente"), ...providers, t("lo ejecuta")], rows: roles.map((role) => [role, ...providers.map((provider) => cell(role, provider)), EXECUTOR[value.executors?.[role]?.executor ?? "principal"] ?? value.executors[role].executor]) } },
      adjusted.length ? t`Ajustado por ti: ${adjusted.join(", ")}.` : null,
      byRisk.length ? { title: t("Según el riesgo de la tarea") } : null,
      byRisk.length ? { table: { columns: [t("agente"), t("proveedor"), ...Object.values(RISKS)], rows: byRisk } } : null,
      ...(value.model_notices ?? []).map((notice) => ({ status: "warn", text: sentence(notice) })),
      value.save_at ? { status: "info", text: t`Ahorro desde el ${value.save_at} % del cupo: ${some(value.saving) ? t`activo, ${value.saving.map((entry) => t`${entry.account} lleva el ${entry.used_percent} %`).join(t(" y "))}` : t("ahora no actúa")}.` } : null,
      { next: `nilo profile:set --profile ${(value.profiles ?? []).filter((name) => name !== value.profile).join("|")}`, text: t("Para cambiarlo:") }];
  },
  next: (value) => [value.active ? { pairs: [[t("trabajo en curso"), [value.active.unit_id, value.active.goal ?? value.active.status].filter(Boolean).join(" · ")], ["initiative", value.active.initiative_id]] } : null,
    ...nextStep(value.next), some(value.blockers) ? { title: t("Lo que bloquea") } : null, ...(value.blockers ?? []).map(blockerLine),
    ...(value.external_paused ?? []).map((pause) => ({ status: "warn", text: pause.why })),
    value.human_gate?.pending ? { status: "warn", text: t`${plural(value.human_gate.pending, t("pregunta"))} para ti`, command: "nilo human-gate:list" } : null,
    value.update_available ? { status: "info", text: t`Hay una versión nueva de Nilo: ${value.update_available.latest ?? ""}`.trim(), command: "nilo update --apply" } : null,
    { pairs: [[t("units abiertas"), value.open_units], [t("en marcha"), some(value.in_flight)?.length], [t("frentes en pausa"), some(value.paused_streams)?.length]] }],
  report: (value) => [{ title: value.since ? t`Desde ${when(value.since)}` : t("Lo último") },
    { pairs: [["units", plural(value.units?.length ?? 0, t("cambio"))], ["commits", value.commits?.length ?? 0], [t("preguntas para ti"), value.human_gate?.length ?? 0]] },
    some(value.units) ? objectsTable(value.units) : null, some(value.commits) ? { list: first(value.commits.map((commit) => (scalar(commit) ? commit : [commit.hash?.slice(0, 8) ?? commit.sha?.slice(0, 8), commit.subject ?? commit.message].filter(Boolean).join(" ")))) } : null,
    ...(some(value.human_gate) ? [{ status: "warn", text: t`${plural(value.human_gate.length, t("pregunta"))} por contestar`, command: "nilo human-gate:list" }] : []),
    { title: t("Trabajo sin ti") }, autonomyLine(value.autonomy?.autonomy),
    { pairs: [[t("despertares"), value.autonomy?.wakes?.total], [t("sesiones"), value.autonomy?.unattended?.length]] },
    ...(value.autonomy?.wakes?.failed ?? []).map((wake) => ({ status: "fail", text: `${when(wake.at)}: ${wake.why}` })), ...nextStep(value.next)],
  status: (value) => {
    const states = new Map();
    for (const item of value.work_items ?? []) states.set(item.status, (states.get(item.status) ?? 0) + 1);
    const open = (value.work_items ?? []).filter((item) => !["DONE", "CANCELLED"].includes(item.status));
    return [{ status: value.ok ? "ok" : "fail", text: value.ok ? t("El proyecto está sano") : t("El proyecto tiene errores") },
      { pairs: [["units", [...states].map(([state, count]) => `${count} ${state}`).join(", ") || t("ninguna")], [t("reservas vivas"), value.claims?.length ?? 0]] },
      open.length ? { title: t("Abiertas") } : null, open.length ? { table: { columns: ["unit", t("estado"), t("objetivo")], rows: open.slice(0, 20).map((item) => [item.id, item.status, item.goal]) } } : null,
      open.length > 20 ? t`y ${open.length - 20} más` : null];
  },
  "note:list": (value) => {
    const notes = Object.entries(value.notes ?? {}).flatMap(([topic, list]) => list.map((note) => [note.id, topic, note.state ?? note.status, note.title]));
    return [notes.length ? { title: plural(notes.length, t`nota ${value.status === "todas" ? t("en total") : value.status}`, t`notas ${value.status === "todas" ? t("en total") : `${value.status}s`}`) } : { status: "info", text: t("Ninguna nota") },
      { table: { columns: [t("nota"), t("tema"), t("estado"), t("título")], rows: notes } }, value.repeated_hint ? { status: "warn", text: `${value.repeated_hint}: ${value.repeated_ids.map((entry) => entry.id).join(", ")}` } : null,
      notes.length ? { next: `nilo note:show ${notes[0][0]}`, text: t("Para leer una entera:") } : null];
  },
  "memory:cards": (value) => !value.cards ? [] : [{ title: t`${value.cards.valid} de ${plural(value.entries, t("nota"))} con su ficha comprobada` },
    { table: { columns: [t("página"), t("notas"), t("caracteres")], rows: value.pages.map((page) => [page.page, page.entries, page.chars]) } },
    ...value.pages.filter((page) => page.over).map((page) => ({ status: "warn", text: t`${page.page}: ${page.not_shown} notas no caben y sólo se nombran` })),
    value.use?.notes_opened ? t`Los agentes abrieron ${plural(value.use.notes_opened, t("nota"))}: ${value.use.already_given} ya las tenían delante` : null,
    value.split ? { status: "warn", text: value.split } : null, value.hint ? { status: "info", text: value.hint } : null],
  "memory:page": (value) => [value.text ?? null],
  "memory:learn": (value) => !value.changes ? [] : [{ title: value.enabled ? t("La memoria aprende de lo que los agentes tienen que buscar") : t("La mejora de la memoria está apagada") },
    { pairs: [[t("este mes"), learnedMonth(value.this_month)], [t("el mes anterior"), learnedMonth(value.last_month)]] },
    { table: { columns: [t("nota"), t("cambio"), t("para deshacerlo")], rows: value.changes.map((change) => [change.note, learnedChange(change), change.undone ? t("deshecho") : `nilo memory:learn:undo --id ${change.id}`]) } }],
  "memory:learn:run": (value) => value.status !== "improved" ? [] : [{ status: "ok", text: t`La memoria acierta más: ${value.after.reserved.right} de ${value.after.reserved.of} en las sesiones reservadas, antes ${value.before.reserved.right}` },
    { table: { columns: [t("nota"), t("cambio")], rows: value.adopted.map((change) => [change.note, learnedChange(change)]) } }, { next: value.undo, text: t("Para deshacerlo:") }],
  "memory:list": (value) => [some(value.entries) ? { title: plural(value.entries.length, t("entrada en la memoria"), t("entradas en la memoria")) } : { status: "info", text: t("La memoria del proyecto está vacía") },
    { table: { columns: [t("nombre"), t("tema"), t("qué dice")], rows: (value.entries ?? []).map((entry) => [entry.name, entry.topic, entry.description]) } },
    ...(value.entries ?? []).filter((entry) => entry.stale || entry.changed).map((entry) => ({ status: "warn", text: `${entry.name}: ${entry.stale ? t("obsoleta") : t`cambió lo que cita (${entry.changed.map((source) => source.path ?? source).join(", ")})`}` })),
    ["core-omitted", "nearly-full"].includes(value.budget?.state) ? { status: "warn", text: value.budget.means } : null,
    some(value.duplicates) ? { status: "warn", text: t`Entradas que se repiten: ${value.duplicates.map((group) => (Array.isArray(group) ? group.join(t(" y ")) : sentence(group))).join("; ")}` } : null],
  validate: (value) => [{ status: value.ok ? "ok" : "fail", text: value.ok ? t`El proyecto es válido${value.counts?.work_items ? `: ${plural(value.counts.work_items, "unit")}` : ""}` : t`El proyecto tiene ${plural(value.errors?.length ?? 0, "error", t("errores"))}` }],
  // Sus fallos y avisos están en los propios checks.
  doctor: (value) => {
    const by = (...states) => value.checks.filter((check) => states.includes(check.status));
    const line = (status) => (check) => ({ status, text: `${check.id}: ${check.detail}`, command: check.command });
    const failed = by("FAIL"), warned = by("WARN"), well = by("PASS");
    return [{ status: value.ok ? "ok" : "fail", text: t`${plural(well.length, t("comprobación"), t("comprobaciones"))} bien, ${plural(warned.length, t("aviso"))} y ${plural(failed.length, t("fallo"))}` },
      ...failed.map(line("fail")), ...warned.map(line("warn")),
      ...by("INFO").map(line("info")), ...value.checks.filter((check) => !["FAIL", "WARN", "PASS", "INFO"].includes(check.status)).map(line("info")),
      well.length ? { text: t`Bien: ${well.map((check) => check.id).join(", ")}`, color: "dim" } : null];
  },
  init: ({ plan, result, environment, ready, chat, codex }) => [{ status: result.dryRun ? "info" : "ok", text: result.dryRun ? t`Nilo escribiría ${plural(result.created.length, t("fichero"))} en ${plan.root}` : t`Nilo está instalado en ${plan.root}` },
    { pairs: [[t("ficheros"), result.dryRun ? null : plural(result.created.length, t("nuevo"), t("nuevos"))], [t("sin tocar"), result.preserved.length || null], [t("reemplazados"), some(result.replaced)?.join(", ")], [t("actualizados"), some(result.updated)?.join(", ")],
      [t("control de versiones"), plan.scm === "none" ? t("ninguno: Nilo guarda sus propias instantáneas") : null]] },
    ...(result.preservedInstructions ?? []).map((entry) => ({ status: "info", text: t`Tus instrucciones de ${entry.path} se conservan${entry.preserved_at ? t` en ${entry.preserved_at}` : ""}` })),
    ...(environment?.missing ?? []).map((entry) => ({ status: "warn", text: `${entry.tool} ${entry.state === "unsupported" ? t("tiene una versión no soportada") : entry.state === "broken" ? t("no arranca") : t("no está")}: ${entry.why}. ${entry.remedy}` })),
    codex ? { status: "warn", text: codex } : null,
    ready?.ok === false ? { status: "warn", text: t`Antes del primer encargo: ${ready.detail}` } : null,
    ready?.ok === false ? { next: ready.command, text: t("La orden:") } : null,
    result.dryRun ? { next: "nilo init", text: t("Nada se ha escrito. Para instalarlo:") } : t("Abre Claude Code o Codex en esa carpeta y pídele lo que quieras hacer. Si quieres que antes conozca el proyecto, pídele que lo explore."),
    chat && !result.dryRun ? { next: "nilo chat:connect", text: t("Y si quieres hablarle también desde tu celular:") } : null],
});
const SAME_FORM = Object.freeze({ mount: "init" });

/** Los comandos con forma propia; los demás usan la general. */
export const HUMAN_FORMS = Object.freeze([...Object.keys(FORMS), ...Object.keys(SAME_FORM)]);

/** Lo que contesta un comando a una persona. La última línea dice cómo verlo todo, si `--json` lo da. */
export function humanOutput(command, value, ui, { detail = true } = {}) {
  const form = FORMS[SAME_FORM[command] ?? command];
  const body = render([...(form ? form(value) : [{ title: command }, ...general(value)]), ...unique(problems(value))], ui);
  return detail ? `${body}\n\n${render([{ text: t("Todo el detalle: la misma orden con --json"), color: "dim" }], ui)}` : body;
}
