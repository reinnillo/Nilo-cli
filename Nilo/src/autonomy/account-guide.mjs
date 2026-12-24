import { cancelled, choose, confirm } from "#core/dialog";
import { resolveExecutable } from "#core/system";
import { EXTERNAL_AGENTS, observeSession } from "#agents/external-agents";
import { PROVIDER_IDS } from "#agents/roles";
import { claudeIdentity, connectAccount, linkCliSession, useAccount } from "#autonomy/accounts";
import { answerAccountOffer, offerDue } from "#autonomy/account-offer";
import { DEFAULT_ACCOUNT, accountEnvironment, canonicalAccount, namedAccounts, parseAccount, readRegistry } from "#autonomy/machine";

/**
 * La guía para conectar cuentas (CU6, 1.7.4): una sola, con tres entradas, `nilo
 * account:connect` sin nombre, `nilo setup` y `nilo update`. El propietario sólo elige; la
 * conexión de cada cuenta es la de siempre (`connectAccount`). Dejarla a medias
 * conserva lo que ya se conectó.
 */

const NAMES = Object.freeze(["personal", "trabajo"]);
const listed = (names) => new Intl.ListFormat("es", { type: "conjunction" }).format(names);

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
    const name = await ui.ask(`Ponle un nombre corto para reconocerla (Intro: ${suggested}): `) || suggested;
    if (taken.includes(name.toLowerCase())) { ui.say([{ status: "warn", text: `Ya tienes una cuenta ${name}: elige otro nombre` }]); continue; }
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== DEFAULT_ACCOUNT) return name;
    ui.say([{ status: "warn", text: "Sólo letras sin acentos, números, puntos y guiones" }]);
  }
}

const freeName = (names, taken) => {
  for (const name of names) if (name && !taken.includes(name)) return name;
  for (let index = 2; ; index += 1) if (!taken.includes(`cuenta-${index}`)) return `cuenta-${index}`;
};

/** La cuenta que ya está abierta, por un año: anotada como la misma, para no contarla dos veces, y si las terminales entran con ella. */
async function connectOpenSession(ui, { email, taken, env, connect }) {
  ui.say([{ title: "Un año para la cuenta que ya tienes iniciada" }, "Tu sesión de siempre no se toca. Nilo guarda aparte un acceso de un año para los agentes que lance con ella."]);
  const name = await askName(ui, freeName([email?.split("@")[0].toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, ""), "principal"], taken), taken);
  const account = await connect({ name, env, ui, identity: email });
  await linkCliSession(account.account, env);
  ui.say([{ status: "ok", text: `${account.account} ya tiene acceso por un año, hasta el ${account.expires_at}` },
    "Tus terminales pueden entrar también con ese acceso, y así su sesión no caduca. A cambio, en ellas dejan de funcionar Remote Control y los conectores de claude.ai."]);
  if (await confirm(ui, "¿Quieres que entren con él?", false)) {
    const { terminal } = await useAccount({ name, provider: "claude", env });
    ui.say(terminal.loads ? [{ status: "ok", text: "Hecho: lo usarán las terminales que abras desde ahora" }]
      : [`Añade esta línea, una sola vez, a tu perfil (${terminal.where}):`, { next: terminal.line }]);
  } else ui.say([{ text: `Se quedan como están. Si cambias de idea: nilo account:use ${name}`, color: "dim" }]);
  return account.account;
}

async function connectOther(ui, { provider, taken, env, connect }) {
  const name = await askName(ui, freeName(NAMES, taken), taken);
  const account = await connect({ name, provider, env, ui });
  ui.say([{ status: account.checked === false ? "warn" : "ok", text: `${account.account} está conectada${account.expires_at ? `, hasta el ${account.expires_at}` : ""}` },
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
      if (!claude && !codex) throw Object.assign(new Error("ACCOUNT-CLI-MISSING: aquí no hay ni Claude Code ni Codex: instala uno y vuelve a empezar"), { code: "ACCOUNT-CLI-MISSING" });
      if (!connected.length) {
        ui.say([{ title: "Tus cuentas en esta máquina" }, { list: [
          ...Object.entries(providers).filter(([, state]) => state?.open).map(([provider, state]) => `${EXTERNAL_AGENTS[provider].name}: ${state.email ?? "una sesión"} iniciada${state.linked ? `, y con acceso por un año como ${state.linked}` : ""}`),
          named.length ? `Conectadas en Nilo: ${listed(named.map((account) => account.key))}` : "Ninguna conectada en Nilo todavía"] },
        "Con dos o más, Nilo puede mandar agentes a cada una. Se conectan una sola vez."]);
      }
      const choice = await choose(ui, connected.length ? "¿Algo más?" : "¿Qué quieres hacer?", [
        ...(claude ? [["claude", claude.open ? "Conectar otra cuenta de Claude, por un año" : "Conectar una cuenta de Claude, por un año"]] : []),
        ...(claude?.open && !claude.linked ? [["open", `Dar un año de acceso a la que ya está iniciada${claude.email ? ` (${claude.email})` : ""}`]] : []),
        ...(codex ? [["codex", "Conectar otra cuenta de Codex"]] : []),
        [null, connected.length ? "Nada más" : "Nada, salir"]]);
      if (choice === null) break;
      const context = { taken: named.map((account) => account.name.toLowerCase()), env, connect };
      try { connected.push(choice === "open" ? await connectOpenSession(ui, { ...context, email: claude.email }) : await connectOther(ui, { ...context, provider: choice })); } catch (error) {
        if (cancelled(error)) throw error;
        ui.say([{ status: "warn", text: error.message }]);
      }
    }
  } catch (error) {
    if (!cancelled(error)) throw error;
    ui.say([{ text: `Lo dejamos aquí${connected.length ? `; ${listed(connected)} ${connected.length === 1 ? "se queda conectada" : "se quedan conectadas"}` : ""}. Para seguir otro día: nilo account:connect`, color: "dim" }]);
  }
  return { status: connected.length ? "connected" : "unchanged", connected };
}

/** Al instalar y al actualizar: la guía ahora, más adelante o nunca. Lo de antes ya está hecho: aquí nada lo deshace. */
export async function offerGuide({ ui, env = process.env, now = new Date(), guide = guideAccounts }) {
  if (!await offerDue("connect", { env, now })) return [];
  try {
    ui.say([{ title: "Tus cuentas" }, "Nilo trabaja con la cuenta que tu agente tiene iniciada. Si tienes otra, te guío para conectarla, y para dar a las dos un acceso que dura un año."]);
    const later = await choose(ui, "¿Lo hacemos?", [["now", "Sí, ahora: unos minutos por cuenta"], [7, "Pregúntame en una semana"], [30, "Pregúntame en un mes"], ["never", "No me lo preguntes más"]], 2);
    if (later === "now") return (await guide({ ui, env })).connected;
    await answerAccountOffer({ topic: "connect", env, now, ...(later === "never" ? { decline: true } : { later }) });
    ui.say([{ text: "Cuando quieras hacerlo: nilo account:connect", color: "dim" }]);
  } catch (error) { if (!cancelled(error)) ui.say([{ status: "warn", text: `${error.message}. Para intentarlo otra vez: nilo account:connect` }]); }
  return [];
}
