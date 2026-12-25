// «Ajustes» (IW4, 1.8.0): lo que decides tú, sin escribir órdenes. Nada se cambia sin decir antes a qué afecta.
// Los datos no van en el modelo de la vista: son de tu equipo, y sólo los recibe un navegador autorizado.

const accountLabel = (key) => { const [provider, name] = key.split(":"); return `${provider === "codex" ? "Codex" : "Claude"}${name === "default" ? "" : ` · ${name}`}`; };
const nameList = (items) => items.map((item) => `<b>${esc(item)}</b>`).join(", ");
const titleOf = (view, id) => view.work.initiatives.find((entry) => entry.id === id)?.title ?? id;

/** Una línea de ajuste: qué es, cómo está y su botón. */
const setting = (id, { title, state, on = null, text, control = "" }) => `<li class="setting" data-key="setting:${esc(id)}"><div class="row"><b>${esc(title)}</b>
    <span class="chip ${on ? "tone-done" : "plain"}">${esc(state)}</span></div>${text ? `<p class="muted small">${text}</p>` : ""}${control}</li>`;

/** Lo que haría el primer despertar, en palabras simples. */
function autonomyEffect(view, chosen, preview) {
  const lines = [`Nilo trabajará sin ti en ${chosen.map((id) => `<b>${esc(titleOf(view, id))}</b>`).join(", después en ")}, y parará al terminar.`,
    "No publica ni despliega; lo que tengas que decidir te espera aquí. Si te sientas a trabajar, te cede el sitio."];
  const units = preview?.preview?.units ?? [];
  if (units.length) lines.push(`Empezaría por ${units.map((entry) => `<b>${esc(allUnits(view.work).find((unit) => unit.ref === entry.unit)?.title ?? entry.unit)}</b>${entry.model ? ` (con ${esc(entry.model)})` : ""}`).join(", ")}.`);
  if (preview && !units.length) lines.push("Ahora mismo no hay nada que pueda empezar solo: esperará a que lo haya.");
  if (preview && !preview.budget) lines.push("Puede gastar todo el cupo de tu cuenta: este proyecto no tiene un límite de consumo.");
  return lines;
}

function unattendedSection(settings, view) {
  const { unattended } = settings;
  const open = view.work.initiatives.filter((entry) => entry.progress.closed < entry.progress.total && !entry.paused);
  const key = "autonomy:on";
  const rows = [];
  const need = "La primera vez hay que prepararlo en este equipo. Pídeselo a tu agente en una conversación: <b>«quiero que trabajes sin mí en este proyecto»</b>. Él te pregunta lo que haga falta y lo deja listo.";
  if (unattended.active) {
    rows.push(setting("autonomy", { title: "Trabajar sin ti", state: "Encendido", on: true, text: `Trabaja en ${unattended.initiatives.map((id) => `<b>${esc(titleOf(view, id))}</b>`).join(", después en ")}.`,
      control: decision("autonomy:off", { label: "Apagar", name: "autonomy:off", done: "Apagado", effect: () => ["Nilo dejará de trabajar sin ti en este proyecto, y lo que esté haciendo ahora se detiene. Lo hecho se queda."] }) }));
  } else {
    rows.push(setting("autonomy", { title: "Trabajar sin ti", state: "Apagado", text: !unattended.registered ? need : open.length ? "Elige en qué, en el orden en que lo quieras." : "No hay nada pendiente en lo que trabajar.",
      control: !unattended.registered || !open.length ? "" : `<div class="checks">${open.map((entry) => checkbox(key, entry.id, `${esc(entry.title)} <span class="muted small">${entry.progress.closed}/${entry.progress.total}</span>`, [])).join("")}</div>
        ${decision(key, { label: "Encender", name: "autonomy:on", preview: true, primary: true, done: "Encendido", data: (draft) => ({ initiatives: draft.choice ?? [] }), problem: (draft) => (draft.choice?.length ? null : "Marca al menos una."),
          effect: (draft, preview) => autonomyEffect(view, draft.choice ?? [], preview) })}` }));
  }
  rows.push(setting("resume", { title: "Seguir solo cuando vuelva el cupo", state: unattended.resume ? "Encendido" : "Apagado", on: unattended.resume,
    text: unattended.appointments.length ? `Tiene pendiente seguir con ${unattended.appointments.map((entry) => `<b>${esc(titleOf(view, entry.initiative))}</b> (${esc(fullDate(entry.due_at))})`).join(", ")}.`
      : "Si tu cuenta se agota a mitad de un trabajo, Nilo lo sigue a la hora en que vuelve el cupo.",
    control: unattended.resume
      ? decision("resume", { label: "Apagar", name: "resume", data: () => ({ on: false }), done: "Apagado", effect: () => ["Nilo no seguirá solo en este proyecto, y lo que hubiera retomado así se detiene."] })
      : decision("resume", { label: "Encender", name: "resume", data: () => ({ on: true }), done: "Encendido", effect: () => ["Si una conversación de este proyecto se corta por el cupo, Nilo la sigue cuando vuelve, sólo con lo que estaba haciendo. No publica, no despliega y no borra. Si vuelves antes, no hace nada."] }) }));
  if (unattended.registered) rows.push(setting("inspect", { title: "Revisar el proyecto cada día", state: unattended.inspection ? "Encendido" : "Apagado", on: unattended.inspection, text: "Busca problemas sin que se lo pidas y te los enseña en «Decisiones».",
    control: unattended.inspection
      ? decision("inspect", { label: "Apagar", name: "autonomy:inspect", data: () => ({ on: false }), done: "Apagado", effect: () => ["Nilo dejará de revisar este proyecto por su cuenta. Lo que ya encontró se queda."] })
      : decision("inspect", { label: "Encender", name: "autonomy:inspect", data: () => ({ on: true }), done: "Encendido", effect: () => ["Una vez al día, Nilo revisará este proyecto sin que estés. Gasta algo del cupo de tu cuenta."] }) }));
  return `<section class="card section" data-section="settings-unattended"><div class="card-head"><h2>Sin ti</h2></div>
    ${unattended.disabled ? `<div class="banner tone-waiting">${icon("alert")}El administrador de este equipo apagó lo que Nilo hace solo: nada de esto arranca hasta que lo quite.</div>` : ""}
    <ul class="plain settings">${rows.join("")}</ul></section>`;
}

const NOTICE_LABEL = { questions: "Cuando algo espera tu respuesta", endings: "Cuando termina una tanda de trabajo sin ti", accounts: "Cuando una cuenta se agota o hay que renovarla" };

function chatSection({ chat }) {
  if (!chat.channels.length) return `<section class="card section" data-section="settings-chat"><div class="card-head"><h2>Desde el celular</h2></div>
    <p>Puedes hablar con Nilo desde una app de mensajes. Se conecta una vez y pide datos tuyos, así que se hace en tu terminal:</p>${commandBox("nilo chat:connect")}</section>`;
  const now = [...Object.keys(NOTICE_LABEL).filter((kind) => chat.notify[kind]), ...(chat.notify.brief ? ["brief"] : [])];
  const key = "chat:notify";
  const chosen = (draft) => draft.choice ?? now;
  const kinds = (draft) => Object.keys(NOTICE_LABEL).filter((kind) => chosen(draft).includes(kind));
  return `<section class="card section" data-section="settings-chat"><div class="card-head"><h2>Desde el celular</h2><span class="muted small">por ${esc(chat.channels.join(" y "))}</span></div>
    <ul class="plain settings">
    ${setting("chat-open", { title: "Este proyecto en el chat", state: chat.open ? "Abierto" : "Cerrado", on: chat.open, text: chat.others.length ? `También abres desde el chat: ${chat.others.map(esc).join(", ")}.` : "",
      control: chat.open
        ? decision("chat:project", { label: "Cerrar", name: "chat:project", data: () => ({ open: false }), done: "Cerrado al chat", effect: () => ["Desde el chat ya no se podrá trabajar en este proyecto. Tus conversaciones siguen guardadas."] })
        : decision("chat:project", { label: "Abrir al chat", name: "chat:project", data: () => ({ open: true }), done: "Abierto al chat", effect: () => ["Podrás pedirle a Nilo cambios en este proyecto desde tu celular. Sólo te obedece a ti, y lo delicado te lo pregunta antes."] }) })}
    ${setting("chat-notices", { title: "Qué te avisa", state: kinds({ choice: now }).length ? "Avisa" : "No avisa", on: kinds({ choice: now }).length > 0, text: "Vale para todos tus proyectos de este equipo.",
      control: `<div class="checks">${Object.entries(NOTICE_LABEL).map(([kind, label]) => checkbox(key, kind, label, now)).join("")}${checkbox(key, "brief", "Avisos cortos, sin detalles del proyecto", now)}</div>
      ${decision(key, { label: "Guardar avisos", name: "chat:notify", done: "Avisos guardados", data: (draft) => ({ only: kinds(draft), brief: chosen(draft).includes("brief") }),
        effect: (draft) => [kinds(draft).length ? `Nilo te escribirá: ${kinds(draft).map((kind) => `<b>${NOTICE_LABEL[kind].toLowerCase()}</b>`).join(", ")}.` : "Nilo no te avisará de nada por el chat.", "Afecta a todos tus proyectos de este equipo."] })}` })}
    </ul></section>`;
}

/** Lo que cambia al usar una cuenta: qué proyectos la toman y qué no se toca. */
function accountEffect(label, everywhere, preview) {
  const lines = everywhere ? [`Nilo y tus terminales nuevas usarán ${label}. Afecta a este y a tus otros proyectos de este equipo que usaban la anterior.`] : [`Lo que Nilo lance en este proyecto irá con ${label}. Tus otros proyectos siguen igual.`];
  const moved = preview?.changed?.length ?? 0;
  if (everywhere && preview) lines.push(moved ? `Pasan a ella ${plural(moved, "proyecto", "proyectos")}: ${preview.changed.map((entry) => `<b>${esc(entry.root.split(/[\\/]/).filter(Boolean).at(-1))}</b>`).join(", ")}.` : "Ningún proyecto tenía elegida la anterior.");
  if (everywhere && preview?.kept?.length) lines.push(`${plural(preview.kept.length, "proyecto sigue", "proyectos siguen")} con la suya.`);
  lines.push("Lo que ya está trabajando termina con la que tenía.");
  return lines;
}

function accountsSection({ accounts, share }) {
  const several = (provider) => accounts.filter((entry) => entry.connected && entry.account.startsWith(`${provider}:`)).length > 1;
  const rows = accounts.filter((entry) => entry.connected || entry.here || entry.projects.length).map((entry) => {
    const label = `<b>${esc(accountLabel(entry.account))}</b>`;
    const choose = entry.connected && several(entry.account.split(":")[0]);
    const use = (everywhere) => decision(`account:${everywhere ? "all" : "here"}/${entry.account}`, { label: everywhere ? "Usar en todo" : "Usar en este proyecto", name: "account:use", preview: true, done: "Cuenta cambiada",
      data: () => ({ account: entry.account, everywhere }), effect: (_, preview) => accountEffect(label, everywhere, preview),
      after: (result) => [...(result.warnings ?? []), everywhere && result.terminal && !result.terminal.loads ? `Para que tus terminales también la usen, añade una vez esta línea a tu perfil (${result.terminal.where}): ${result.terminal.line}` : null] });
    return `<li class="setting" data-key="setting:${esc(entry.account)}"><div class="row">${label}${entry.session ? '<span class="muted small">la sesión iniciada en este equipo</span>' : ""}
        ${entry.principal ? '<span class="chip tone-accent">La de todo</span>' : ""}${entry.here ? '<span class="chip tone-done">En este proyecto</span>' : ""}</div>
      ${entry.projects.length ? `<p class="muted small">También en ${entry.projects.map(esc).join(", ")}</p>` : ""}${entry.warning ? `<p class="small problem">${icon("alert")} ${esc(entry.warning)}</p>` : ""}
      ${choose && !(entry.here && entry.principal) ? `<div class="decisions">${entry.here ? "" : use(false)}${entry.principal ? "" : use(true)}</div>` : ""}</li>`;
  }).join("");
  const key = "account:share";
  const connected = accounts.filter((entry) => entry.connected).map((entry) => entry.account);
  const chosen = (draft) => (draft.choice ?? share).filter((account) => connected.includes(account));
  const shareRow = connected.length < 2 ? "" : setting("share", { title: "Repartir el trabajo entre tus cuentas", state: share.length ? "Encendido" : "Apagado", on: share.length > 0,
    text: "Marca las que quieras que se repartan los agentes. Sin ninguna, cada proyecto usa sólo la suya.",
    control: `<div class="checks">${connected.map((account) => checkbox(key, account, esc(accountLabel(account)), share)).join("")}</div>
      ${decision(key, { label: "Guardar el reparto", name: "account:share", preview: true, done: "Reparto guardado", data: (draft) => ({ accounts: chosen(draft) }),
        effect: (draft, preview) => [chosen(draft).length ? `Los agentes de todos tus proyectos de este equipo se repartirán entre ${nameList(chosen(draft).map(accountLabel))}.` : "Cada proyecto volverá a usar sólo su cuenta.",
          ...(preview?.warnings ?? []).map(esc)],
        after: (result) => (result.checked ?? []).filter((entry) => !entry.ready).map((entry) => `${accountLabel(entry.account)} no puede trabajar ahora: ${entry.why}`) })}` });
  return `<section class="card section" data-section="settings-accounts"><div class="card-head"><h2>Cuentas</h2></div>
    <ul class="plain settings">${rows}${shareRow}</ul>
    <details class="other" data-key="account:new"><summary class="small">Conectar otra cuenta</summary><p class="small">Se abre la ventana de Claude o de Codex para que entres tú, así que se hace en tu terminal, una vez:</p>${commandBox("nilo account:connect")}</details></section>`;
}

const SettingsView = {
  act: decide,
  ticking: (ctx) => acting.able(ctx),
  render(ctx) {
    const title = '<div class="view-title"><h1>Ajustes</h1><p>Lo que decides tú. Antes de cambiar nada te digo a qué afecta.</p></div>';
    if (!acting.live) return `${title}<div class="empty">Esto es una copia: los ajustes se cambian en la página de tu equipo.</div>`;
    if (ctx.past) return `${title}<div class="empty">Estás viendo el pasado: vuelve a ahora para cambiar algo.</div>`;
    if (acting.authorized === null) return `${title}<div class="empty">Cargando…</div>`;
    if (!acting.authorized) return `${title}${pairingCard("Cambia los ajustes desde aquí")}`;
    const { value, error } = acting.wantSettings(ctx);
    const problem = error ? `<div class="banner tone-waiting" role="alert">${icon("alert")}No pude leer los ajustes: ${esc(error)}</div>` : "";
    return `${title}${allowedLine()}${problem}${value ? `${unattendedSection(value, ctx.view)}${chatSection(value)}${accountsSection(value)}` : error ? "" : '<div class="empty">Leyendo los ajustes…</div>'}
      <p class="muted small">Pausar o retomar una parte del trabajo se hace en <a href="#/trabajo">Trabajo</a>; contestar lo que Nilo te pregunta, en <a href="#/decisiones">Decisiones</a>.</p>`;
  },
};
