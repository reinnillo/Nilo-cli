import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, readdirSync } from "node:fs";
import { LANGUAGES, agentLanguage, ownerLanguage, reader } from "#core/language";
import { written } from "#core/text-format";

export { either, p } from "#core/text-format";

/**
 * Lo que Nilo dice, en el idioma de quien lo lee (EN1, 1.8.0). El texto se escribe en español en su sitio, con `t`, y es
 * la clave de su traducción en `locales/en/`. Una prueba exige que cada uno la tenga, con los mismos huecos.
 */
const LOCALES = new URL("./locales/", import.meta.url);
const catalogs = new Map();

/** Las traducciones de un idioma; las de la página y el instalador (`area`) van aparte, y sólo se leen para ellos. */
export function catalog(language, area = null) {
  const id = `${language}/${area ?? ""}`;
  if (!catalogs.has(id)) {
    const folder = new URL(`${language}/${area ? `${area}/` : ""}`, LOCALES);
    catalogs.set(id, new Map(readdirSync(folder).filter((name) => name.endsWith(".json"))
      .flatMap((name) => Object.entries(JSON.parse(readFileSync(new URL(name, folder), "utf8"))))));
  }
  return catalogs.get(id);
}

const other = new AsyncLocalStorage();
let audience = null;
const spoken = new Map();

/** Cambia para quién escribe este proceso; sin decirlo, lo dice su entorno. */
export function speakTo(reader) { audience = reader; spoken.clear(); }

function current() {
  const listener = other.getStore() ?? audience ?? reader();
  if (listener.language) return listener.language;
  if (!spoken.has(listener)) spoken.set(listener, listener === "agent" ? agentLanguage() : ownerLanguage().language);
  return spoken.get(listener);
}

/** El idioma en que se está hablando, para fechas y listas. */
export const locale = () => (current() === "es" ? "es" : "en-US");

/** Lo que `build` escribe, para otro lector, también si tarda: la pregunta que un agente deja al propietario, o lo que un chat pide a un agente. */
const speaking = (listener, build) => (other.getStore()?.language ? build() : other.run(listener, build));
export const toOwner = (build) => speaking("owner", build);
export const toAgent = (build) => speaking("agent", build);

/**
 * Lo que `build` escribe en cada idioma de Nilo (ID1, 1.8.5). Lo instalado se reconoce comparándolo con esto y no con lo que
 * escribiría este proceso: lo pudo instalar otro que hablaba distinto, y cada uno daría por malo lo del otro.
 */
export const inEveryLanguage = (build) => Object.keys(LANGUAGES).map((language) => other.run({ language }, build));

/** Un texto para agentes que se prepara una vez por idioma. */
export function forAgent(build) {
  const made = new Map();
  return () => toAgent(() => {
    const language = current();
    if (!made.has(language)) made.set(language, build());
    return made.get(language);
  });
}

export const t = (...args) => written(args, current() === "es" ? null : catalog(current()));

/** Un texto que se guarda en español y se enseña con `t`: así la prueba del catálogo sabe que también se traduce. */
export const stored = (spanish) => spanish;

/** Un texto en todos los idiomas en que Nilo pudo escribirlo: lo que se guardó con uno se reconoce hablando el otro. */
export const wordings = (spanish) => [spanish, catalog("en").get(spanish)].filter((text) => text !== undefined);
export const sameText = (value, spanish) => value === spanish || (value !== undefined && wordings(spanish).includes(value));
