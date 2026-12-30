import { usageError } from "#core/error-class";
import { stored, t, wordings } from "#core/texts";
import { VERSION } from "#core/version";
import { acceptedFlags, helpText, usageEntries } from "#cli/usage";

/**
 * La ayuda que se lee (TR2, 1.7.3). `nilo --help` imprimía el texto entero, 885
 * líneas, dijera lo que dijera el comando que lo acompañaba. Ahora `nilo help`
 * cabe en una pantalla con lo que usa una persona, `nilo COMANDO --help` da sólo
 * lo suyo y `nilo help --all`, el texto completo.
 *
 * Todo sale del texto de `#cli/usage`, que además es el que valida los
 * argumentos: aquí sólo está el grupo de cada comando, y una prueba exige que
 * ninguno se quede sin él.
 */

/** Los que usa una persona, con lo que hacen en una línea: son la ayuda corta. */
const DAILY = Object.freeze({
  next: t("Qué toca ahora en este proyecto"),
  top: t("Verlo en vivo en la terminal, y contestar lo que te espera"),
  view: t("Verlo todo en el navegador: trabajo, agentes y consumo"),
  report: t("Qué ha pasado desde la última vez que escribiste"),
  "human-gate:list": t("Las preguntas que esperan tu respuesta"),
  "note:add": t("Apuntar una idea o un pendiente"),
  "profile:show": t("Qué modelo usa cada agente, y cómo cambiarlo"),
  "profile:advice": t("Qué modelo te rinde más en este proyecto"),
  "account:list": t("Tus cuentas y cuánto cupo les queda"),
  "account:use": t("Cambiar de cuenta"),
  "account:share": t("Repartir los agentes entre tus cuentas"),
  "resume:on": t("Seguir solo cuando vuelva tu cupo"),
  "chat:open": t("Seguir aquí lo que hablaste desde el celular"),
  "autonomy:status": t("Qué hace Nilo sin ti, y cuándo"),
});
const SETUP = Object.freeze({
  setup: t("Preparar un proyecto para trabajar con Nilo, paso a paso"),
  init: t("Lo mismo sin preguntas, para un script o un agente"),
  "account:connect": t("Conectar tus cuentas, con una guía paso a paso"),
  "autonomy:setup": t("Dejar que Nilo trabaje solo en lo que elijas"),
  "chat:connect": t("Hablar con Nilo desde tu celular"),
  doctor: t("Comprobar que todo está bien, y qué hacer si no"),
  update: t("Actualizar el programa y poner al día tus proyectos"),
  upgrade: t("Poner al día sólo este proyecto"),
  completion: t("Que el tabulador complete los comandos y tus nombres"),
  language: t("En qué idioma te habla Nilo, y cambiarlo"),
  uninstall: t("Quitar Nilo de un proyecto"),
});

const names = (text) => Object.freeze(text.trim().split(/\s+/));

/** Los grupos por su nombre, que se puede escribir en los dos idiomas. */
export const GROUP_NAMES = [stored("diario"), stored("instalacion"), stored("trabajo"), stored("agentes"), stored("interno")];

/** Cada comando de la ayuda, en un solo grupo. */
export const COMMAND_GROUPS = Object.freeze({
  diario: Object.freeze([...Object.keys(DAILY), ...names(`help status note:search note:list note:show note:close note:reopen resume:off autonomy:on autonomy:off profile:set
    profile:create profile:delete human-gate:answer initiative:priority stream:list stream:pause stream:resume stream:assign metrics diagnose metrics:flow metrics:subagents owner:show owner:set`)]),
  instalacion: Object.freeze([...Object.keys(SETUP), ...names(`mount scm:use scm:status validate agents:integration agents:hooks:sync agents:autonomy account:offer account:remove autonomy:install autonomy:uninstall
    autonomy:offer autonomy:takeover autonomy:inspect:on autonomy:inspect:off wake:runs hub:init hub:join hub:sync hub:show hub:report hub:part:deliver hub:contract:publish hub:contract:read initiative:share
    view:allow view:browsers view:revoke project:pack project:rehearse docker:on docker:off docker:status chat:project chat:notify chat:status chat:disconnect git:identity:show git:identity:apply git:identity:check git:hooks:install note:import note:import:list note:import:restore upgrade:verify upgrade:rollback improve harness:feedback harness:feedback:list harness:feedback:show
    harness:feedback:comment processes:list processes:clean runtime:clean filesystem:doctor agents:doctor roles:doctor quality:doctor`)]),
  trabajo: names(`scm:commit context generate deploy deploy:config persona:config persona:check verify:config verify:live verify:clean verify:skip ui:paths work:add work:quick work:list work:show work:review work:definition-report work:update work:block:scope work:interface work:split work:remove work:plan
    work:plan:write work:reconcile work:verify work:archive work:index:rebuild work:search plan:audit plan:lint claim release claims human-gate:add decision:record history history:record
    quality:validation:list quality:validation:add quality:validation:remove quality:container failures:list failures:check failures:dismiss structure:check architecture:show architecture:propose architecture:apply suggest:list suggest:propose suggest:apply
    explore explore:offer explore:classify explore:apply explore:verify explore:report explore:probe explore:finding explore:findings inspect inspect:explore inspect:triage inspect:decide
    finding:add finding:list finding:verify finding:resolve finding:accept-limitation code:unit:validate external:contract:record external:contract:show`),
  agentes: names(`guide brief memory:add memory:list memory:search memory:show memory:page memory:cards memory:cards:write memory:cards:undo memory:learn memory:learn:run memory:learn:undo memory:learn:on memory:learn:off memory:sync memory:recover memory:remove memory:import memory:import:finish memory:import:list memory:import:restore memory:review memory:review:check memory:review:finish memory:review:restore memory:review:cancel
    memory:review:history memory:review:show memory:reset-context note:review session:list session:purpose session:capability delegation:add delegation:complete delegation:started delegation:list external:list external:run
    external:status roles:list code:run:start code:run:show code:run:brief code:run:try code:run:develop code:run:recover code:run:escalate code:run:debug:open code:run:debug code:run:log
    code:block:checks code:block:status code:block:show code:block:accept code:block:audit code:block:diagnose`),
  interno: names(`autonomy:hook session:hook delegation:hook claim:hook memory:hook credentials:hook session:failure:hook metrics:subagent:hook metrics:session:hook tool:gate delicate:run write:gate git:credential git:identity:guard wake wake:probe-beat
    resume:run chat:listen chat:turn unattended:supervise external:supervise code:block:supervise`),
});

/** El uso y el texto de cada comando, tal como están en la ayuda completa. */
function sections() {
  const found = [];
  for (const line of helpText().split("\n")) {
    if (/^ {2}nilo [a-z]/.test(line)) found.push({ name: line.trim().split(/\s+/)[1], lines: [line.slice(2)] });
    else if (found.length && /^ {4}/.test(line)) found.at(-1).lines.push(line.slice(2));
    else if (/^\S/.test(line) && found.length) break;
  }
  return found;
}

const summary = (entry) => entry.lines.slice(1).map((line) => line.trim()).find((line) => !/^[[(]?--/.test(line)) ?? "";
/** Qué hace un comando, en una línea; con `featured`, sólo si es de los de la ayuda corta. */
export function commandSummary(name, { featured = false } = {}) {
  return DAILY[name] ?? SETUP[name] ?? (featured ? "" : summary(sections().find((entry) => entry.name === name && summary(entry)) ?? { lines: [] }));
}

const table = (rows) => rows.map(([name, text]) => `  ${name.padEnd(17)}  ${text}`);

/** `nilo help`: una pantalla. */
export function shortHelp() {
  return [`Nilo ${VERSION}`, "", t("Uso: nilo COMANDO [opciones]"), "", t("A diario"), ...table(Object.entries(DAILY)), "", t("Instalar y mantener"), ...table(Object.entries(SETUP)), "",
    t("Más ayuda"), ...table([[t("help COMANDO"), t("Todo lo de un comando: nilo help account:use")], [t("help GRUPO"), t`Por grupo: ${Object.keys(COMMAND_GROUPS).map((id) => t(id)).join(", ")}`], ["help --all", t("La ayuda completa")]]), "",
    t("El trabajo lo hacen Claude Code o Codex: ábrelos en tu proyecto y pídelo."), ""].join("\n");
}

/** Los comandos de un grupo o de una familia (`profile`, `code:run`), cada uno con el principio de lo que hace. */
function listing(title, commands) {
  const width = Math.max(...commands.map((name) => name.length));
  return [title, "", ...commands.map((name) => {
    const text = commandSummary(name);
    const room = 78 - width - 4;
    return `  ${name.padEnd(width)}  ${text.length > room ? `${text.slice(0, room - 1).replace(/\s+\S*$/, "")}…` : text}`.trimEnd();
  }), "", t("Lo de uno: nilo help COMANDO"), ""].join("\n");
}

/** La ayuda de un comando, y nada más. Un grupo o una familia da su lista; null si no es nada. */
export function helpFor(topic) {
  const own = sections().filter((entry) => entry.name === topic);
  if (own.length) return `${own.map((entry) => entry.lines.join("\n")).join("\n\n")}\n`;
  const group = Object.keys(COMMAND_GROUPS).find((id) => wordings(id).includes(topic));
  if (group) return listing(t`Comandos de ${group === "instalacion" ? t("instalación") : t(group)}`, COMMAND_GROUPS[group]);
  const family = [...new Set(usageEntries().map((entry) => entry.name).filter((name) => name.startsWith(`${topic}:`)))];
  return family.length ? listing(t`Comandos de ${topic}`, family) : null;
}

/** Cuántas letras hay que cambiar, quitar, poner o intercambiar con la de al lado para pasar de una palabra a otra. */
function distance(left, right) {
  const rows = Array.from({ length: left.length + 1 }, (_, row) => [row, ...Array(right.length).fill(0)]);
  for (let column = 1; column <= right.length; column += 1) rows[0][column] = column;
  for (let row = 1; row <= left.length; row += 1) for (let column = 1; column <= right.length; column += 1) {
    rows[row][column] = Math.min(rows[row - 1][column] + 1, rows[row][column - 1] + 1, rows[row - 1][column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1));
    if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) rows[row][column] = Math.min(rows[row][column], rows[row - 2][column - 2] + 1);
  }
  return rows[left.length][right.length];
}

/** La palabra conocida a una o dos letras de la escrita, o null: con palabras muy cortas, a una. */
function closest(word, known) {
  const [best] = known.map((name) => [name, distance(word, name)]).sort((left, right) => left[1] - right[1]);
  return best && best[1] <= (word.replace(/^--/, "").length < 5 ? 1 : 2) ? best[0] : null;
}

/** El error de un comando que no existe, con el que quizá se quería o con los de su familia (`code:run:status` → `code:run`). */
export function unknownCommand(command) {
  const commands = [...new Set(usageEntries().map((entry) => entry.name))];
  const near = closest(command, commands);
  if (near) return usageError(t`Comando desconocido: ${command}; quizá es \`nilo ${near}\``);
  let family = command;
  while (family.includes(":")) {
    family = family.slice(0, family.lastIndexOf(":"));
    const siblings = commands.filter((name) => name.startsWith(`${family}:`));
    if (siblings.length) return usageError(t`Comando desconocido: ${command}; los de ${family} son ${siblings.join(", ")}: \`nilo help ${family}\``);
  }
  return usageError(t`Comando desconocido: ${command}; los que hay los da \`nilo help\``);
}

/** El de un argumento que el comando no conoce: la flag suya que más se le parece, o dónde ver las que admite. */
export function unknownArgument(command, arg) {
  if (!usageEntries().some((entry) => entry.name === command)) return unknownCommand(command);
  const near = arg.startsWith("--") ? closest(arg, acceptedFlags(command)) : null;
  return usageError(t`Argumento desconocido: ${arg}; ${near ? t`quizá es ${near}` : t`los de ${command} los da \`nilo help ${command}\``}`);
}
