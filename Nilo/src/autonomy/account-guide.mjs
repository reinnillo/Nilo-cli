import { cancelled, choose, confirm } from "#core/dialog";
import { resolveExecutable } from "#core/system";
import { observeSession } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { PROVIDER_IDS } from "#agents/roles";
import { claudeIdentity, connectAccount, linkCliSession, shareAccounts, useAccount, workingAccounts } from "#autonomy/accounts";
import { answerAccountOffer, offerDue } from "#autonomy/account-offer";
import { CLAUDE_LIMITS_NOTICE, DEFAULT_ACCOUNT, accountEnvironment, canonicalAccount, namedAccounts, parseAccount, readRegistry } from "#autonomy/machine";
import { locale, t } from "#core/texts";

/**
 * La guía para conectar cuentas (CU6, 1.7.4): una sola, con tres entradas, `nilo
 * account:connect` sin nombre, `nilo setup` y `nilo update`. El propietario sólo elige; la
 * conexión de cada cuenta es la de siempre (`connectAccount`). Dejarla a medias
 * conserva lo que ya se conectó. Con dos o más, pregunta también si se reparten (CU5).
 */

const NAMES = Object.freeze(["personal", "trabajo"]);
const listed = (names) => new Intl.ListFormat(locale(), { type: "conjunction" }).format(names);

/** Qué hay en esta máquina: las CLI instaladas, la sesión de cada una y las cuentas ya conectadas. */
async function whatThereIs(env) {
  const [named, registry] = [await namedAccounts(env), await readRegistry(env)];
  const providers = Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async (provider) => {
    try { await resolveExecutable(EXTERNAL_AGENTS[provider].command, env); } catch { return [provider, null]; }
    const { env: session } = await accountEnvironment(provider, DEFAULT_ACCOUNT, env);
    const open = (await observeSession(provider, { env: session }).catch(() => null)) === true;
    const email = open && provider === "claude" ? (await claudeIdentity(session)).email : null;
    const same = canonicalAccount(registry, `${provider}:${DEFAULT_ACCOUNT}`);
    return [provider, { open, email, linked: parseAccount(same).name === DEFAULT_ACCOUNT ? null : same }];
  })));
  return { named, providers };
}

/** Un nombre corto que no sea de otra: repetirlo cambiaría su token por el de ésta. */
async function askName(ui, suggested, taken) {
  for (;;) {
    const name = await ui.ask(t`Ponle un nombre corto para reconocerla (Intro: ${suggested}): `) || suggested;
    if (taken.includes(name.toLowerCase())) { ui.say([{ status: "warn", text: t`Ya tienes una cuenta ${name}: elige otro nombre` }]); continue; }
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== DEFAULT_ACCOUNT) return name;
    ui.say([{ status: "warn", text: t("Sólo letras sin acentos, números, puntos y guiones") }]);
  }
}

const freeName = (names, taken) => {
  for (const name of names) if (name && !taken.includes(name)) return name;
  for (let index = 2; ; index += 1) if (!taken.includes(`cuenta-${index}`)) return `cuenta-${index}`;
};

/** La cuenta que ya está abierta, por un año: anotada como la misma, para no contarla dos veces, y si las terminales entran con ella. */
async function connectOpenSession(ui, { email, taken, env, connect }) {
  ui.say([{ title: t("Un año para la cuenta que ya tienes iniciada") }, t("Tu sesión de siempre no se toca. Nilo guarda aparte un acceso de un año para los agentes que lance con ella.")]);
  const name = await askName(ui, freeName([email?.split("@")[0].toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, ""), "principal"], taken), taken);
  const account = await connect({ name, env, ui, identity: email });
  await linkCliSession(account.account, env);
  ui.say([{ status: "ok", text: t`${account.account} ya tiene acceso por un año, hasta el ${account.expires_at}` },
    t("Tus terminales pueden entrar también con ese acceso, y así su sesión no caduca. A cambio, en ellas dejan de funcionar Remote Control y los conectores de claude.ai.")]);
  if (await confirm(ui, t("¿Quieres que entren con él?"), false)) {
    const { terminal } = await useAccount({ name, provider: "claude", env });
    ui.say(terminal.loads ? [{ status: "ok", text: t("Hecho: lo usarán las terminales que abras desde ahora") }]
      : [t`Añade esta línea, una sola vez, a tu perfil (${terminal.where}):`, { next: terminal.line }]);
  } else ui.say([{ text: t`Se quedan como están. Si cambias de idea: nilo account:use ${name}`, color: "dim" }]);
  return account.account;
}

async function connectOther(ui, { provider, taken, env, connect }) {
  const name = await askName(ui, freeName(NAMES, taken), taken);
  const account = await connect({ name, provider, env, ui });
  ui.say([{ status: account.checked === false ? "warn" : "ok", text: t`${account.account} está conectada${account.expires_at ? t`, hasta el ${account.expires_at}` : ""}` },
    ...[...(account.warnings ?? []), account.note].filter(Boolean)]);
  return account.account;
}

/** `nilo account:connect` sin nombre: qué cuentas hay, y conectar las que quiera, de una en una. Devuelve las conectadas. */
export async function guideAccounts({ ui, env = process.env, connect = connectAccount }) {
  const connected = [];
  try {
    for (;;) {
      const { named, providers } = await whatThereIs(env);
      const { claude, codex } = providers;
      if (!claude && !codex) throw Object.assign(new Error(t("ACCOUNT-CLI-MISSING: aquí no hay ni Claude Code ni Codex: instala uno y vuelve a empezar")), { code: "ACCOUNT-CLI-MISSING" });
      if (!connected.length) {
        ui.say([{ title: t("Tus cuentas en esta máquina") }, { list: [
          ...Object.entries(providers).filter(([, state]) => state?.open).map(([provider, state]) => t`${EXTERNAL_AGENTS[provider].name}: ${state.email ?? t("una sesión")} iniciada${state.linked ? t`, y con acceso por un año como ${state.linked}` : ""}`),
          named.length ? t`Conectadas en Nilo: ${listed(named.map((account) => account.key))}` : t("Ninguna conectada en Nilo todavía")] },
        t("Con dos o más, Nilo puede mandar agentes a cada una. Se conectan una sola vez.")]);
      }
      const choice = await choose(ui, connected.length ? t("¿Algo más?") : t("¿Qué quieres hacer?"), [
        ...(claude ? [["claude", claude.open ? t("Conectar otra cuenta de Claude, por un año") : t("Conectar una cuenta de Claude, por un año")]] : []),
        ...(claude?.open && !claude.linked ? [["open", t`Dar un año de acceso a la que ya está iniciada${claude.email ? ` (${claude.email})` : ""}`]] : []),
        ...(codex ? [["codex", t("Conectar otra cuenta de Codex")]] : []),
        [null, connected.length ? t("Nada más") : t("Nada, salir")]]);
      if (choice === null) { if (connected.length) await offerShare({ ui, env }); break; }
      const context = { taken: named.map((account) => account.name.toLowerCase()), env, connect };
      try { connected.push(choice === "open" ? await connectOpenSession(ui, { ...context, email: claude.email }) : await connectOther(ui, { ...context, provider: choice })); } catch (error) {
        if (cancelled(error)) throw error;
        ui.say([{ status: "warn", text: error.message }]);
      }
    }
  } catch (error) {
    if (!cancelled(error)) throw error;
    ui.say([{ text: t`Lo dejamos aquí${connected.length ? `; ${listed(connected)} ${connected.length === 1 ? t("se queda conectada") : t("se quedan conectadas")}` : ""}. Para seguir otro día: nilo account:connect`, color: "dim" }]);
  }
  return { status: connected.length ? "connected" : "unchanged", connected };
}

const LATER = Object.freeze([[7, t("Pregúntame en una semana")], [30, t("Pregúntame en un mes")]]);
const answered = (topic, when, options) => answerAccountOffer({ topic, ...options, ...(when === "never" ? { decline: true } : { later: when }) });

/**
 * Con varias cuentas y sin repartir (CU5, 1.7.4): si Nilo reparte los agentes entre
 * ellas. Antes pregunta si la sesión iniciada es una de las conectadas, que es lo
 * que un token no dice y la haría contar dos veces.
 */
export async function offerShare({ ui, env = process.env, now = new Date() }) {
  if (!await offerDue("share", { env, now })) return;
  const session = `claude:${DEFAULT_ACCOUNT}`;
  let accounts = await workingAccounts(env);
  const named = accounts.filter((key) => key !== session && parseAccount(key).provider === "claude");
  if (accounts.includes(session) && named.length && canonicalAccount(await readRegistry(env), session) === session) {
    const { env: own } = await accountEnvironment("claude", DEFAULT_ACCOUNT, env);
    const { email } = await claudeIdentity(own);
    const same = await choose(ui, t`La cuenta que Claude tiene iniciada${email ? ` (${email})` : ""}, ¿es alguna de las que has conectado?`, [...named.map((key) => [key, t`Sí, es ${key}`]), [null, t("No, es otra")]]);
    if (same) { await linkCliSession(same, env); accounts = accounts.filter((key) => key !== session); }
  }
  if (accounts.length < 2) return;
  ui.say([{ title: t("Repartir los agentes") }, t`Tienes ${accounts.length} cuentas: ${listed(accounts)}. Nilo puede mandar cada agente a la que tenga más cupo libre en ese momento.`,
    ...(accounts.filter((key) => parseAccount(key).provider === "claude").length > 1 ? [{ text: CLAUDE_LIMITS_NOTICE, color: "dim" }] : [])]);
  const when = await choose(ui, t("¿Los reparto?"), [["now", t("Sí, entre todas")], ...LATER, ["never", "No"]]);
  if (when === "now") {
    await shareAccounts({ names: accounts, env });
    ui.say([{ status: "ok", text: t("Hecho. nilo top enseña qué cuenta usa cada agente") }, { text: t("Para quitarlo: nilo account:share --off"), color: "dim" }]);
  } else {
    await answered("share", when, { env, now });
    ui.say([{ text: t("Cuando quieras hacerlo: nilo account:share --all"), color: "dim" }]);
  }
}

/** Al instalar y al actualizar: con varias cuentas, si se reparten; con una, la guía ahora, más adelante o nunca. Lo de antes ya está hecho: aquí nada lo deshace. */
export async function offerGuide({ ui, env = process.env, now = new Date(), guide = guideAccounts }) {
  try {
    await offerShare({ ui, env, now });
    if (!await offerDue("connect", { env, now })) return [];
    ui.say([{ title: t("Tus cuentas") }, t("Nilo trabaja con la cuenta que tu agente tiene iniciada. Si tienes otra, te guío para conectarla, y para dar a las dos un acceso que dura un año.")]);
    const later = await choose(ui, t("¿Lo hacemos?"), [["now", t("Sí, ahora: unos minutos por cuenta")], ...LATER, ["never", t("No me lo preguntes más")]], 2);
    if (later === "now") return (await guide({ ui, env })).connected;
    await answered("connect", later, { env, now });
    ui.say([{ text: t("Cuando quieras hacerlo: nilo account:connect"), color: "dim" }]);
  } catch (error) { if (!cancelled(error)) ui.say([{ status: "warn", text: t`${error.message}. Para intentarlo otra vez: nilo account:connect` }]); }
  return [];
}
