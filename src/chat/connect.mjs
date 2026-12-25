import { basename } from "node:path";
import { assertAttending, confirm } from "#core/dialog";
import { containingProject } from "#core/paths";
import { qrLines } from "#core/qr";
import { CHANNELS } from "#chat/channels";
import { ORDERS, introduction } from "#chat/commands";
import { cleanError, listConnections, readConnection, removeConnection, saveChannelState, readChannelState, saveConnection } from "#chat/connection";
import { pairingDoor } from "#chat/door";
import { startListening, stopListening } from "#chat/listen";
import { PAIRING_MS, createCode, waitForOwner } from "#chat/pairing";
import { openChatProjects, updateChatProject } from "#chat/projects";
import { t } from "#core/texts";

/**
 * `nilo chat:connect` y `chat:disconnect` (CH4, 1.7.5). Conectar es del propietario, en su
 * terminal o en la página que autorizó (`#chat/connect-session`): pide lo que declara el canal, lo prueba y espera el código que dice quién
 * manda. Hasta ese momento no se guarda nada.
 */
const failure = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

async function pick(id, { ui, channels: all, env }) {
  // Uno en pruebas no se enseña: hay que escribir su nombre entero.
  const channels = all.filter((channel) => !channel.trial);
  if (id === undefined) {
    const connected = new Set((await listConnections(env)).map((connection) => connection.id));
    ui.say([{ title: t("¿Por dónde quieres hablar con Nilo?") }, { list: channels.map((channel, index) => `${index + 1}. ${channel.name}${connected.has(channel.id) ? t(" (conectado)") : ""}${channel.needs ? ` — ${channel.needs}` : ""}`) }]);
    const answer = await ui.ask(t("Número: "));
    id = channels[Number(answer) - 1]?.id ?? answer.toLowerCase();
  }
  const typed = String(id).toLowerCase();
  // Basta con el principio de su nombre, si es de uno solo.
  const alike = channels.filter((entry) => typed && entry.id.startsWith(typed));
  const channel = all.find((entry) => entry.id === typed) ?? (alike.length === 1 ? alike[0] : undefined);
  if (!channel) throw failure("CHAT-CHANNEL-UNKNOWN", t`no hay ningún canal ${id}; los que hay: ${channels.map((entry) => entry.id).join(", ") || t("ninguno")}`);
  return channel;
}

/** Pide un dato hasta que tenga la forma que espera el canal. */
async function askField(field, ui) {
  for (;;) {
    const value = String(await (field.secret ? ui.secret : ui.ask)(`${field.label}: `)).trim();
    const problem = value ? field.problem?.(value) : t("está vacío");
    if (!problem) return value;
    ui.say([{ status: "fail", text: t`No sirve: ${problem}.` }]);
  }
}

/** Lo que hace falta para entrar, probado. Un dato que el canal no acepta se vuelve a pedir. */
async function credentials(channel, ui, env) {
  for (;;) {
    let data = {};
    let entered = false;
    for (const field of channel.fields) data[field.key] = await askField(field, ui);
    const connection = { data, secret: channel.fields.filter((field) => field.secret).map((field) => field.key) };
    try {
      if (channel.connect) { data = await channel.connect({ data, ui, env }); entered = true; }
      ui.say([t("Comprobando la conexión…")]);
      const checked = await channel.check({ data, env });
      return { checked, data: { ...data, ...checked.data }, secret: [...new Set([...connection.secret, ...(checked.secret ?? [])])] };
    } catch (error) {
      const clean = cleanError(error, { data, secret: [...connection.secret, ...Object.keys(data)] });
      if (entered) await channel.revoke({ data, env }).catch(() => {});
      if (!error.again) throw clean;
      ui.say([{ status: "fail", text: clean.message }]);
    }
  }
}

/** El código en la terminal: con el enlace dibujado, si se puede, y siempre también escrito. */
async function showCode(ui, { link, code, minutes, to, action = t("pulsa el botón de empezar") }) {
  const drawn = link ? await qrLines(link, ui.terminal) : null;
  ui.say([{ title: t("Falta saber que eres tú") },
    t`${link ? t`${drawn ? t("Apunta con la cámara de tu celular, o abre este enlace en él,") : t("Abre este enlace en tu celular")} y ${action}` : t`Escribe este código a ${to}`}, en los próximos ${minutes} minutos:`]);
  if (drawn) ui.print(drawn.join("\n"));
  ui.print(link ? t`  ${link}\n  (o mándale el código ${code})` : `  ${code}`);
}

export async function connectChannel({ channel: id, project = ".", ui = null, env = process.env, channels = CHANNELS, now = Date.now, pairingMs = PAIRING_MS, code = createCode(), start = startListening } = {}) {
  if (!ui) throw failure("CHAT-CONNECT-TERMINAL", t("conectar un canal es del propietario: escribe nilo chat:connect en tu terminal"));
  const channel = await pick(id, { ui, channels, env });
  const connected = await readConnection(channel.id, env);
  if (connected && !channel.manage) throw failure("CHAT-CHANNEL-CONNECTED", t`${channel.name} ya está conectado; para cambiarlo, antes: nilo chat:disconnect ${channel.id}`);
  if (connected) {
    const { link = null, code: again = null, ...result } = await channel.manage({ data: connected.data, ui, env });
    if (again) await showCode(ui, { link, code: again, minutes: Math.round(pairingMs / 60_000), to: connected.identity ?? channel.name });
    return { channel: channel.id, name: channel.name, status: "managed", account: connected.identity ?? null, ...result };
  }
  ui.say([{ title: t`Conectar ${channel.name}` }, ...(channel.intro ?? [])]);
  const { checked, data, secret } = await credentials(channel, ui, env);
  const base = { id: channel.id, identity: checked.identity ?? null, data, secret, ...(checked.capabilities ? { capabilities: checked.capabilities } : {}) };
  let saved = false;
  let door = null;
  try {
    const secretCode = checked.code ?? code;
    if (channel.capabilities.inbound === "push") door = await pairingDoor({ adapter: channel, data, env });
    const link = checked.link?.(secretCode) ?? null;
    ui.say([{ status: "ok", text: t`${channel.name} responde${checked.identity ? `: ${checked.identity}` : ""}.` }, ...(checked.notes ?? [])]);
    if (ui.pairing) await ui.pairing({ name: channel.name, identity: checked.identity ?? null, link, code: secretCode, expires_at: new Date(now() + pairingMs).toISOString() });
    else await showCode(ui, { link, code: secretCode, minutes: Math.round(pairingMs / 60_000), to: checked.identity ?? channel.name, action: checked.action });
    let cursor = checked.cursor ?? null;
    const next = door?.next ?? (async ({ signal }) => { const batch = await channel.receive({ data, cursor, signal }); cursor = batch.cursor ?? cursor; return batch; });
    const { owner } = await waitForOwner({ next, code: secretCode, expiresAt: now() + pairingMs, now, signal: ui.signal });
    // Quien escucha abre la misma puerta en cuanto arranca.
    await door?.close();
    door = null;
    const prepared = await channel.ready?.({ data, owner, commands: Object.entries(ORDERS).map(([name, text]) => ({ name, text })) }) ?? {};
    if (prepared.notes?.length) ui.say(prepared.notes);
    if (prepared.capabilities) base.capabilities = { ...base.capabilities, ...prepared.capabilities };
    base.data = { ...base.data, ...prepared.data };
    assertAttending(ui.signal);
    await saveConnection({ ...base, owner, connected_at: new Date(now()).toISOString() }, env);
    saved = true;
    const state = await readChannelState(channel.id, env);
    state.cursor = cursor;
    state.last_inbound_at = new Date(now()).toISOString();
    ui.say([{ status: "ok", text: t`Eres ${owner.name ?? owner.id}. Nilo sólo le hará caso a esa cuenta.` }]);
    const root = await containingProject(project).catch(() => null);
    if (root && !(await openChatProjects(env)).includes(root) && await confirm(ui, t`¿Abrir ${basename(root)} al chat, para que puedas trabajar en él desde ahí?`, false)) await updateChatProject(root, (entry) => { entry.open = true; }, env);
    const projects = await openChatProjects(env);
    state.queue.push({ thread: null, text: `${introduction(projects)}${projects.length ? t(" Escríbeme lo que necesitas, o /ayuda.") : ""}` });
    await saveChannelState(channel.id, state, env);
    await start({ env });
    return { channel: channel.id, name: channel.name, status: "connected", account: base.identity, owner: owner.name ?? owner.id, projects, ...(projects.length ? {} : { next: "nilo chat:project --allow" }) };
  } catch (error) {
    await door?.close();
    if (saved) await removeConnection(channel.id, env);
    // Lo que el canal dio sólo para esto se anula: si no, quedaría una llave que nadie usa.
    if (channel.connect) await channel.revoke({ data, env }).catch(() => {});
    throw cleanError(error, base);
  }
}

/** Corta un canal: aquí en el acto, aunque no haya red, y después en su servidor. */
export async function disconnectChannel({ channel: id, env = process.env, channels = CHANNELS, stop = stopListening } = {}) {
  const connected = await listConnections(env);
  const connection = connected.find((entry) => entry.id === id) ?? (id === undefined && connected.length === 1 ? connected[0] : null);
  if (!connection) throw failure("CHAT-CHANNEL-UNKNOWN", id === undefined && connected.length ? t`di cuál: ${connected.map((entry) => entry.id).join(", ")}` : t`${id ?? t("ningún canal")} no está conectado`);
  await removeConnection(connection.id, env);
  if (connected.length === 1) await stop({ env });
  const channel = channels.find((entry) => entry.id === connection.id);
  const result = { channel: connection.id, status: "disconnected", note: t("Tus conversaciones siguen guardadas en este equipo.") };
  try { const revoked = await channel?.revoke({ data: connection.data, env }); return { ...result, ...(revoked?.note ? { note: `${result.note} ${revoked.note}` } : {}) }; } catch (error) {
    return { ...result, warnings: [t`Nilo ya no usa ese canal, pero no pude anular su acceso en ${channel?.name ?? connection.id}: ${cleanError(error, connection).message}. Anúlalo allí.`] };
  }
}
