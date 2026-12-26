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
  const lines = [t`Nilo trabajará sin ti en ${chosen.map((id) => `<b>${esc(titleOf(view, id))}</b>`).join(t(", después en "))}, y parará al terminar.`,
    t("No publica ni despliega; lo que tengas que decidir te espera aquí. Si te sientas a trabajar, te cede el sitio.")];
  const units = preview?.preview?.units ?? [];
  if (units.length) lines.push(t`Empezaría por ${units.map((entry) => `<b>${esc(allUnits(view.work).find((unit) => unit.ref === entry.unit)?.title ?? entry.unit)}</b>${entry.model ? t` (con ${esc(entry.model)})` : ""}`).join(", ")}.`);
  if (preview && !units.length) lines.push(t("Ahora mismo no hay nada que pueda empezar solo: esperará a que lo haya."));
  if (preview && !preview.budget) lines.push(t("Puede gastar todo el cupo de tu cuenta: este proyecto no tiene un límite de consumo."));
  return lines;
}

function unattendedSection(settings, view) {
  const { unattended } = settings;
  const open = view.work.initiatives.filter((entry) => entry.progress.closed < entry.progress.total && !entry.paused);
  const key = "autonomy:on";
  const rows = [];
  const need = t("La primera vez hay que prepararlo en este equipo. Pídeselo a tu agente en una conversación: <b>«quiero que trabajes sin mí en este proyecto»</b>. Él te pregunta lo que haga falta y lo deja listo.");
  if (unattended.active) {
    rows.push(setting("autonomy", { title: t("Trabajar sin ti"), state: t("Encendido"), on: true, text: t`Trabaja en ${unattended.initiatives.map((id) => `<b>${esc(titleOf(view, id))}</b>`).join(t(", después en "))}.`,
      control: decision("autonomy:off", { label: t("Apagar"), name: "autonomy:off", done: t("Apagado"), effect: () => [t("Nilo dejará de trabajar sin ti en este proyecto, y lo que esté haciendo ahora se detiene. Lo hecho se queda.")] }) }));
  } else {
    rows.push(setting("autonomy", { title: t("Trabajar sin ti"), state: t("Apagado"), text: !unattended.registered ? need : open.length ? t("Elige en qué, en el orden en que lo quieras.") : t("No hay nada pendiente en lo que trabajar."),
      control: !unattended.registered || !open.length ? "" : `<div class="checks">${open.map((entry) => checkbox(key, entry.id, `${esc(entry.title)} <span class="muted small">${entry.progress.closed}/${entry.progress.total}</span>`, [])).join("")}</div>
        ${decision(key, { label: t("Encender"), name: "autonomy:on", preview: true, primary: true, done: t("Encendido"), data: (draft) => ({ initiatives: draft.choice ?? [] }), problem: (draft) => (draft.choice?.length ? null : t("Marca al menos una.")),
          effect: (draft, preview) => autonomyEffect(view, draft.choice ?? [], preview) })}` }));
  }
  rows.push(setting("resume", { title: t("Seguir solo cuando vuelva el cupo"), state: unattended.resume ? t("Encendido") : t("Apagado"), on: unattended.resume,
    text: unattended.appointments.length ? t`Tiene pendiente seguir con ${unattended.appointments.map((entry) => `<b>${esc(titleOf(view, entry.initiative))}</b> (${esc(fullDate(entry.due_at))})`).join(", ")}.`
      : t("Si tu cuenta se agota a mitad de un trabajo, Nilo lo sigue a la hora en que vuelve el cupo."),
    control: unattended.resume
      ? decision("resume", { label: t("Apagar"), name: "resume", data: () => ({ on: false }), done: t("Apagado"), effect: () => [t("Nilo no seguirá solo en este proyecto, y lo que hubiera retomado así se detiene.")] })
      : decision("resume", { label: t("Encender"), name: "resume", data: () => ({ on: true }), done: t("Encendido"), effect: () => [t("Si una conversación de este proyecto se corta por el cupo, Nilo la sigue cuando vuelve, sólo con lo que estaba haciendo. No publica, no despliega y no borra. Si vuelves antes, no hace nada.")] }) }));
  if (unattended.registered) rows.push(setting("inspect", { title: t("Revisar el proyecto cada día"), state: unattended.inspection ? t("Encendido") : t("Apagado"), on: unattended.inspection, text: t("Busca problemas sin que se lo pidas y te los enseña en «Decisiones»."),
    control: unattended.inspection
      ? decision("inspect", { label: t("Apagar"), name: "autonomy:inspect", data: () => ({ on: false }), done: t("Apagado"), effect: () => [t("Nilo dejará de revisar este proyecto por su cuenta. Lo que ya encontró se queda.")] })
      : decision("inspect", { label: t("Encender"), name: "autonomy:inspect", data: () => ({ on: true }), done: t("Encendido"), effect: () => [t("Una vez al día, Nilo revisará este proyecto sin que estés. Gasta algo del cupo de tu cuenta.")] }) }));
  return `<section class="card section" data-section="settings-unattended"><div class="card-head"><h2>${t("Sin ti")}</h2></div>
    ${unattended.disabled ? `<div class="banner tone-waiting">${t`${icon("alert")}El administrador de este equipo apagó lo que Nilo hace solo: nada de esto arranca hasta que lo quite.`}</div>` : ""}
    <ul class="plain settings">${rows.join("")}</ul></section>`;
}

const NOTICE_LABEL = { questions: t("Cuando algo espera tu respuesta"), endings: t("Cuando termina una tanda de trabajo sin ti"), accounts: t("Cuando una cuenta se agota o hay que renovarla") };

/** Lo que dice el recorrido de conectar, el mismo de la terminal: títulos, listas, frases, y un enlace si la línea entera lo es. */
const spoken = (blocks) => blocks.map((block) => {
  if (block.list) return `<ol class="steps">${block.list.map((item) => `<li>${esc(item)}</li>`).join("")}</ol>`;
  if (block.title) return `<h3>${esc(block.title)}</h3>`;
  const text = block.text ?? String(block);
  if (/^https:\/\/\S+$/.test(text)) return `<p><a class="button" href="${esc(text)}" target="_blank" rel="noreferrer noopener">${t("Abrir el enlace")}</a> <span class="muted small break">${esc(text)}</span></p>`;
  return `<p class="${block.status === "fail" ? "problem" : block.color === "dim" ? "muted small" : ""}">${block.status === "fail" ? `${icon("alert")} ` : block.status === "ok" ? `${icon("check")} ` : ""}${esc(text)}</p>`;
}).join("");

/** El código QR como dibujo: tinta sobre papel también en el tema oscuro, que muchas cámaras no lo leen al revés. */
const qrDrawing = (rows) => `<svg class="qr" viewBox="0 0 ${rows.length} ${rows.length}" role="img" aria-label="${t("Código QR del enlace")}" shape-rendering="crispEdges"><path class="paper" d="M0 0h${rows.length}v${rows.length}H0z"/><path class="ink" d="${rows
  .map((row, y) => [...row.matchAll(/1+/g)].map((run) => `M${run.index} ${y}h${run[0].length}v1h-${run[0].length}z`).join("")).join("")}"/></svg>`;

function pairingStep({ name, identity, link, code, qr, expires_at }) {
  const left = Math.max(1, Math.ceil((Date.parse(expires_at) - Date.now()) / 60_000));
  return `<div class="pair-step">${qr ? qrDrawing(qr) : ""}<div><h3>${t("Falta saber que eres tú")}</h3>
    <p>${link ? `${t("Apunta con la cámara de tu celular, o")} <a href="${esc(link)}" target="_blank" rel="noreferrer noopener">${t("abre el enlace")}</a> ${t`si ${esc(name)} está en este equipo, y pulsa el botón de empezar.`}` : `${t("Desde tu celular, escríbele este código a")} <b>${esc(identity ?? name)}</b>.`}</p>
    <p>${link ? t("O mándale este código: ") : ""}<code class="big-code">${esc(code)}</code></p>
    <p class="muted small">${t`Vale ${plural(left, t("minuto"), t("minutos"))} más. En cuanto llegue, sigo solo.`}</p></div></div>`;
}

/** La pregunta que espera respuesta; `turn` dice cuál es, para no contestar a la siguiente. */
function connectingAsk({ turn, kind, label }) {
  if (kind === "confirm") return `<p><b>${esc(label)}</b></p><div class="row"><button class="button primary" type="button" data-do="say" data-act="${turn}" value="yes" data-focus>${t("Sí")}</button><button class="button" type="button" data-do="say" data-act="${turn}" value="no">${t("No")}</button></div>`;
  return `<form data-form="say" data-act="${turn}" class="say"><label for="say">${esc(label)}</label>
    <div class="row"><input id="say" name="say" class="field" type="${kind === "secret" ? "password" : "text"}" autocomplete="off" spellcheck="false" data-focus required><button class="button primary" type="submit">${t("Seguir")}</button></div></form>`;
}

function connectingCard({ value, busy }) {
  const { intro, said, ask, pairing } = value;
  return `<div class="connecting" role="group" aria-label="${t("Conectar el chat")}">${spoken(intro)}<div aria-live="polite">${spoken(said)}</div>${pairing && !ask ? pairingStep(pairing) : ""}
    ${busy ? t('<p class="muted">Un momento…</p>') : ask ? connectingAsk(ask) : pairing ? "" : t('<p class="muted">Esperando…</p>')}
    <p class="muted small">${t("Si cierras esta página, se cancela y no se guarda nada.")} <button class="link-button small" type="button" data-do="leave" data-act="connecting">${t("Cancelar")}</button></p></div>`;
}

/** Cada canal que se puede conectar, con lo que hay que saber antes. */
const connectButtons = (chat) => chat.available.map(({ id, name, needs }) => decision(`chat:connect/${id}`, { label: t`Conectar ${name}`, name: "chat:connect", data: () => ({ channel: id }), done: t("Vamos paso a paso"),
  effect: () => [...(needs ? [t`Esto ${esc(needs)}.`] : []), t("Te guío paso a paso; son unos minutos. Nilo sólo te hará caso a ti."), t("El chat es de todo tu equipo: en cada proyecto decides si se puede trabajar desde ahí."), ...(chat.limit ? [t`Por ahora, ${esc(chat.limit)}.`] : [])],
  after: (result, ctx) => { acting.connecting.error = null; acting.connectingIs(result, ctx); return []; } })).join("");

/** Contestar a la conexión a medias, o dejarla. */
async function talk(kind, turn, value, ctx) {
  const { connecting } = acting;
  if (!connecting.value || connecting.busy) return;
  const answer = connecting.value.ask?.kind === "confirm" ? value === "yes" : value;
  connecting.busy = kind === "say";
  connecting.error = null;
  ctx.repaint();
  await acting.connectingAsk(kind === "say" ? "chat:answer" : "chat:cancel", kind === "say" ? { turn: Number(turn), value: answer } : {}, ctx, { quiet: true });
  connecting.busy = false;
  ctx.repaint();
  focusDecision();
}

function chatSection({ chat, unattended }) {
  const connecting = acting.connecting.value ? connectingCard(acting.connecting) : "";
  const failed = acting.connecting.error && !connecting ? `<p class="small problem" role="alert">${icon("alert")} ${esc(acting.connecting.error)}</p>` : "";
  const more = connecting || (chat.available.length ? `${failed}<div class="decisions">${connectButtons(chat)}</div>` : failed);
  if (!chat.channels.length) return `<section class="card section" data-section="settings-chat"><div class="card-head"><h2>${t("Desde el celular")}</h2></div>
    ${connecting ? "" : t("<p>Habla con Nilo desde una app de mensajes: le preguntas cómo va, contestas sus dudas y te avisa cuando termina.</p>")}${more}</section>`;
  const now = [...Object.keys(NOTICE_LABEL).filter((kind) => chat.notify[kind]), ...(chat.notify.brief ? ["brief"] : [])];
  const key = "chat:notify";
  const chosen = (draft) => draft.choice ?? now;
  const kinds = (draft) => Object.keys(NOTICE_LABEL).filter((kind) => chosen(draft).includes(kind));
  return `<section class="card section" data-section="settings-chat"><div class="card-head"><h2>${t("Desde el celular")}</h2><span class="muted small">${t`por ${esc(chat.channels.map((channel) => channel.name).join(t(" y ")))}`}</span></div>
    <ul class="plain settings">
    ${chat.channels.map(({ id, name, account, owner }) => setting(`chat-${id}`, { title: name, state: chat.listening ? t("Conectado") : t("Sin escuchar"), on: chat.listening,
      text: [account ? `${t("Nilo es")} <b>${esc(account)}</b>.` : "", owner ? `${t("Sólo le hace caso a")} <b>${esc(owner)}</b>.` : "", chat.listening ? "" : unattended.disabled ? t("El administrador de este equipo apagó lo que Nilo hace solo.") : t("Recién conectado tarda hasta un minuto. Si sigue así, escribe <code>nilo chat:status</code> en tu terminal: lo vuelve a poner.")].filter(Boolean).join(" "),
      control: decision(`chat:disconnect/${id}`, { label: t("Desconectar"), name: "chat:disconnect", data: () => ({ channel: id }), done: t`${name} desconectado`,
        effect: () => [t`Nilo dejará de leer y de escribir por ${esc(name)}, en todos tus proyectos de este equipo.`, t("Tus conversaciones siguen guardadas. Para volver, se conecta otra vez.")],
        // Su línea ya no está: si no se pudo anular el acceso allí, se dice en la sección.
        after: (result) => { acting.connecting.error = result.warnings?.join(" ") || null; return []; } }) })).join("")}
    ${setting("chat-open", { title: t("Este proyecto en el chat"), state: chat.open ? t("Abierto") : t("Cerrado"), on: chat.open, text: chat.others.length ? t`También abres desde el chat: ${chat.others.map(esc).join(", ")}.` : "",
      control: chat.open
        ? decision("chat:project", { label: t("Cerrar"), name: "chat:project", data: () => ({ open: false }), done: t("Cerrado al chat"), effect: () => [t("Desde el chat ya no se podrá trabajar en este proyecto. Tus conversaciones siguen guardadas.")] })
        : decision("chat:project", { label: t("Abrir al chat"), name: "chat:project", data: () => ({ open: true }), done: t("Abierto al chat"), effect: () => [t("Podrás pedirle a Nilo cambios en este proyecto desde tu celular. Sólo te obedece a ti, y lo delicado te lo pregunta antes.")] }) })}
    ${setting("chat-notices", { title: t("Qué te avisa"), state: kinds({ choice: now }).length ? t("Avisa") : t("No avisa"), on: kinds({ choice: now }).length > 0, text: t("Vale para todos tus proyectos de este equipo."),
      control: `<div class="checks">${Object.entries(NOTICE_LABEL).map(([kind, label]) => checkbox(key, kind, label, now)).join("")}${checkbox(key, "brief", t("Avisos cortos, sin detalles del proyecto"), now)}</div>
      ${decision(key, { label: t("Guardar avisos"), name: "chat:notify", done: t("Avisos guardados"), data: (draft) => ({ only: kinds(draft), brief: chosen(draft).includes("brief") }),
        effect: (draft) => [kinds(draft).length ? t`Nilo te escribirá: ${kinds(draft).map((kind) => `<b>${NOTICE_LABEL[kind].toLowerCase()}</b>`).join(", ")}.` : t("Nilo no te avisará de nada por el chat."), t("Afecta a todos tus proyectos de este equipo.")] })}` })}
    </ul>${more ? `<details class="other" data-key="chat:more" ${connecting || failed ? "open" : ""}><summary class="small">${t("Conectar otro canal")}</summary>${more}</details>` : ""}</section>`;
}

/** Lo que cambia al usar una cuenta: qué proyectos la toman y qué no se toca. */
function accountEffect(label, everywhere, preview, terminals) {
  const lines = everywhere ? [t`Nilo usará ${label}. Afecta a este y a tus otros proyectos de este equipo que usaban la anterior.`] : [t`Lo que Nilo lance en este proyecto irá con ${label}. Tus otros proyectos siguen igual.`];
  const moved = preview?.changed?.length ?? 0;
  if (everywhere && preview) lines.push(moved ? t`Pasan a ella ${plural(moved, t("proyecto"), t("proyectos"))}: ${preview.changed.map((entry) => `<b>${esc(entry.root.split(/[\\/]/).filter(Boolean).at(-1))}</b>`).join(", ")}.` : t("Ningún proyecto tenía elegida la anterior."));
  if (everywhere && preview?.kept?.length) lines.push(t`${plural(preview.kept.length, t("proyecto sigue"), t("proyectos siguen"))} con la suya.`);
  if (everywhere && terminals) lines.push(t("Tus terminales nuevas entrarán con ella: Nilo añade una línea al final de su perfil, que se quita con nilo account:use --off. Con el acceso de un año, en ellas no funcionan Remote Control ni los conectores de claude.ai."));
  else if (everywhere && preview?.terminal && !preview.terminal.loads) lines.push(t("Tus terminales siguen como están: no has marcado dejarlas listas."));
  lines.push(t("Lo que ya está trabajando termina con la que tenía."));
  return lines;
}

/** Con qué cuenta entra una terminal nueva: lo que se vio al abrirla, no lo que se espera. */
function terminalsAfter({ loads, checked, command }) {
  if (loads) return t("Comprobado: tus terminales nuevas entran con ella.");
  const why = (checked ?? []).filter((entry) => entry.loads !== true && entry.why).map((entry) => `${entry.terminal}: ${entry.why}${entry.command ? ` (${entry.command})` : ""}`);
  return why.length ? t`Tus terminales nuevas todavía no entran con ella. ${why.join(". ")}` : t`Tus terminales nuevas todavía no entran con ella. Para dejarlas listas: ${command}`;
}

function accountsSection({ accounts, share }) {
  const several = (provider) => accounts.filter((entry) => entry.connected && entry.account.startsWith(`${provider}:`)).length > 1;
  const rows = accounts.filter((entry) => entry.connected || entry.here || entry.projects.length).map((entry) => {
    const label = `<b>${esc(accountLabel(entry.account))}</b>`;
    const choose = entry.connected && several(entry.account.split(":")[0]);
    const use = (everywhere) => decision(`account:${everywhere ? "all" : "here"}/${entry.account}`, { label: everywhere ? t("Usar en todo") : t("Usar en este proyecto"), name: "account:use", preview: true, done: t("Cuenta cambiada"),
      data: (draft) => ({ account: entry.account, everywhere, ...(everywhere ? { terminals: (draft.choice ?? []).includes("terminals") } : {}) }), effect: (draft, preview) => accountEffect(label, everywhere, preview, (draft.choice ?? []).includes("terminals")),
      after: (result) => [...(result.warnings ?? []), everywhere && result.terminal ? terminalsAfter(result.terminal) : null] });
    return `<li class="setting" data-key="setting:${esc(entry.account)}"><div class="row">${label}${entry.session ? t('<span class="muted small">la sesión iniciada en este equipo</span>') : ""}
        ${entry.principal ? t('<span class="chip tone-accent">La de todo</span>') : ""}${entry.here ? t('<span class="chip tone-done">En este proyecto</span>') : ""}</div>
      ${entry.projects.length ? `<p class="muted small">${t`También en ${entry.projects.map(esc).join(", ")}`}</p>` : ""}${entry.warning ? `<p class="small problem">${icon("alert")} ${esc(entry.warning)}</p>` : ""}
      ${choose && !(entry.here && entry.principal) ? `<div class="decisions">${entry.here ? "" : use(false)}${entry.principal ? "" : `${use(true)}${checkbox(`account:all/${entry.account}`, "terminals", t("y que entren también mis terminales nuevas"), [])}`}</div>` : ""}</li>`;
  }).join("");
  const key = "account:share";
  const connected = accounts.filter((entry) => entry.connected).map((entry) => entry.account);
  const chosen = (draft) => (draft.choice ?? share).filter((account) => connected.includes(account));
  const shareRow = connected.length < 2 ? "" : setting("share", { title: t("Repartir el trabajo entre tus cuentas"), state: share.length ? t("Encendido") : t("Apagado"), on: share.length > 0,
    text: t("Marca las que quieras que se repartan los agentes. Sin ninguna, cada proyecto usa sólo la suya."),
    control: `<div class="checks">${connected.map((account) => checkbox(key, account, esc(accountLabel(account)), share)).join("")}</div>
      ${decision(key, { label: t("Guardar el reparto"), name: "account:share", preview: true, done: t("Reparto guardado"), data: (draft) => ({ accounts: chosen(draft) }),
        effect: (draft, preview) => [chosen(draft).length ? t`Los agentes de todos tus proyectos de este equipo se repartirán entre ${nameList(chosen(draft).map(accountLabel))}.` : t("Cada proyecto volverá a usar sólo su cuenta."),
          ...(preview?.warnings ?? []).map(esc)],
        after: (result) => (result.checked ?? []).filter((entry) => !entry.ready).map((entry) => t`${accountLabel(entry.account)} no puede trabajar ahora: ${entry.why}`) })}` });
  return `<section class="card section" data-section="settings-accounts"><div class="card-head"><h2>${t("Cuentas")}</h2></div>
    <ul class="plain settings">${rows}${shareRow}</ul>
    <details class="other" data-key="account:new"><summary class="small">${t("Conectar otra cuenta")}</summary><p class="small">${t("Se abre la ventana de Claude o de Codex para que entres tú, así que se hace en tu terminal, una vez:")}</p>${commandBox("nilo account:connect")}</details></section>`;
}

const SettingsView = {
  act: (kind, key, value, ctx, options) => (kind === "say" || kind === "leave" ? talk(kind, key, value, ctx) : decide(kind, key, value, ctx, options)),
  ticking: (ctx) => acting.able(ctx),
  render(ctx) {
    const title = t('<div class="view-title"><h1>Ajustes</h1><p>Lo que decides tú. Antes de cambiar nada te digo a qué afecta.</p></div>');
    if (!acting.live) return `${title}<div class="empty">${t("Esto es una copia: los ajustes se cambian en la página de tu equipo.")}</div>`;
    if (ctx.past) return `${title}<div class="empty">${t("Estás viendo el pasado: vuelve a ahora para cambiar algo.")}</div>`;
    if (acting.authorized === null) return `${title}<div class="empty">${t("Cargando…")}</div>`;
    if (!acting.authorized) return `${title}${pairingCard(t("Cambia los ajustes desde aquí"))}`;
    const { value, error } = acting.wantSettings(ctx);
    const problem = error ? `<div class="banner tone-waiting" role="alert">${t`${icon("alert")}No pude leer los ajustes: ${esc(error)}`}</div>` : "";
    return `${title}${allowedLine()}${problem}${value ? `${unattendedSection(value, ctx.view)}${chatSection(value)}${accountsSection(value)}` : error ? "" : t('<div class="empty">Leyendo los ajustes…</div>')}
      <p class="muted small">${t("Pausar o retomar una parte del trabajo se hace en")} <a href="#/trabajo">${t("Trabajo")}</a>${t("; contestar lo que Nilo te pregunta, en")} <a href="#/decisiones">${t("Decisiones")}</a>.</p>`;
  },
};
