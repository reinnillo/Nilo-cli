import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * En qué idioma habla Nilo (EN1, 1.8.0). A una persona, en el de su equipo o en el que eligió con `nilo language`; a un
 * agente, siempre en el mismo, porque dos versiones de una instrucción acaban diciendo dos cosas.
 */
export const LANGUAGES = Object.freeze({ es: "español", en: "English" });
const AGENT_LANGUAGE = "es";

/** La carpeta de Nilo en esta máquina: lo que es del propietario o de la máquina, y no de un proyecto. */
export function ownerHome(environment = process.env) {
  return resolve(environment.NILO_HOME?.trim() || join(homedir(), ".nilo"));
}

/**
 * Las marcas de que quien lee es un agente aunque haya una terminal: Codex puede
 * ejecutar órdenes en una pseudoterminal. Las de Nilo, la de Claude Code y las
 * que Codex pone a sus comandos (contrastadas en el binario de 0.178.0).
 */
export const AGENT_MARKS = Object.freeze(["NILO_AGENT", "NILO_PROVIDER", "NILO_EXTERNAL_RUN", "NILO_UNATTENDED", "NILO_CHAT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX"]);

/** Lo que un agente deja abierto para una persona, como la página: quien lo lanza lo dice aquí, y no pasa a lo que ese proceso lance después. */
export const READER_MARK = "NILO_READER";
const forOwner = process.env[READER_MARK] === "owner";
delete process.env[READER_MARK];

export const agentRuns = (env = process.env) => AGENT_MARKS.some((mark) => env[mark]);
/** Quién lee lo que escribe este proceso. */
export const reader = () => (agentRuns() && !forOwner ? "agent" : "owner");

/** `es_ES.UTF-8` → `es`; lo que Nilo no habla → `en`; lo que no dice idioma (`C`, `POSIX`) → null. */
function known(locale) {
  const [name] = String(locale ?? "").trim().toLowerCase().split(/[_.@-]/);
  if (!name || name === "c" || name === "posix") return null;
  return Object.hasOwn(LANGUAGES, name) ? name : "en";
}

/** El idioma del sistema. En Windows manda el del sistema y no `LANG`, que Git Bash pone por su cuenta. */
export function systemLanguage(env = process.env, { platform = process.platform, locale = () => Intl.DateTimeFormat().resolvedOptions().locale } = {}) {
  const variables = platform === "win32" ? [env.LC_ALL] : [env.LC_ALL, env.LC_MESSAGES, env.LANG];
  const declared = variables.find((value) => value?.trim());
  return known(declared) ?? (platform === "win32" || !declared ? known(locale()) : null) ?? "en";
}

/** El idioma en que se habla a los agentes. `NILO_AGENT_LANG` es para medir y probar los dos. */
export const agentLanguage = (env = process.env) => known(env.NILO_AGENT_LANG) ?? AGENT_LANGUAGE;

const choicePath = (env) => join(ownerHome(env), "language.json");

function savedChoice(env) {
  try {
    const { language } = JSON.parse(readFileSync(choicePath(env), "utf8"));
    return Object.hasOwn(LANGUAGES, language) ? language : null;
  } catch { return null; }
}

/** Deja escrito en qué idioma habla Nilo a las personas de este equipo. */
export function chooseLanguage(language, env = process.env) {
  mkdirSync(ownerHome(env), { recursive: true });
  writeFileSync(choicePath(env), `${JSON.stringify({ language })}\n`);
  return language;
}

/**
 * El idioma de la persona y de dónde sale. Un equipo que ya usaba Nilo sin haberlo elegido sigue en español: antes no
 * había otro, y un servidor suele decir `en_US` o `C` aunque su dueño hable español.
 */
export function ownerLanguage(env = process.env, system = undefined) {
  const asked = known(env.NILO_LANG);
  if (asked) return { language: asked, source: "environment" };
  const saved = savedChoice(env);
  if (saved) return { language: saved, source: "chosen" };
  if (existsSync(ownerHome(env))) return { language: "es", source: "earlier" };
  return { language: systemLanguage(env, system), source: "system" };
}

/** La primera vez que Nilo corre en un equipo, su idioma queda escrito: la carpeta que cree después no lo cambia. */
export function settleLanguage(env = process.env, system = undefined) {
  const { language, source } = ownerLanguage(env, system);
  if (source !== "system") return language;
  try { return chooseLanguage(language, env); } catch { return language; }
}
