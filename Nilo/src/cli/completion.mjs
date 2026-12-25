import { t } from "#core/texts";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { usageError } from "#core/error-class";
import { containingProject, harnessPaths } from "#core/paths";
import { readJson } from "#core/json";
import { clip } from "#core/terminal";
import { BOOLEAN_FLAGS } from "#cli/arguments";
import { COMMAND_GROUPS, commandSummary } from "#cli/help";
import { acceptedFlags, usageEntries } from "#cli/usage";

/**
 * El tabulador (TR5, 1.7.3). El guion de cada intérprete no sabe nada de Nilo:
 * manda lo escrito a `nilo completion words` y ofrece lo que conteste, así que
 * no envejece con la versión. Los comandos y las opciones salen de la ayuda y
 * los nombres, de sus dueños.
 *
 * La última palabra, la que se está escribiendo, llega con un `=` delante: hay
 * intérpretes que pierden un argumento vacío al llamar a un programa.
 */

const HERE = `# ${t("Lo que completa lo dice la propia nilo, así que no hay que repetirlo al actualizarla.")}`;

const SCRIPTS = Object.freeze({
  // bash parte las palabras por los dos puntos: se lee la línea entera y al final se quita lo que ya dio por escrito.
  bash: `${HERE}
_nilo() {
  local line="\${COMP_LINE:0:COMP_POINT}" word found=() words=()
  read -ra words <<< "$line"
  [[ $line == *[[:space:]] ]] && words+=("")
  local last=$(( \${#words[@]} - 1 ))
  local current="\${words[last]}" before=("\${words[@]:1:last-1}") given=""
  [[ $COMP_WORDBREAKS == *:* && $current == *:* ]] && given="\${current%"\${current##*:}"}"
  while IFS=$'\\t' read -r word _; do
    [[ -n $word ]] && found+=("\${word#"$given"}")
  done < <(nilo completion words \${before[@]+"\${before[@]}"} "=$current" 2>/dev/null)
  COMPREPLY=(\${found[@]+"\${found[@]}"})
}
complete -o default -F _nilo nilo
`,
  zsh: `${HERE}
(( $+functions[compdef] )) || { autoload -Uz compinit && compinit }
_nilo() {
  local line; local -a found
  for line in "\${(@f)$(nilo completion words "\${(@)words[2,CURRENT-1]}" "=$PREFIX" 2>/dev/null)}"; do
    [[ -n $line ]] && found+=("\${\${line%%$'\\t'*}//:/\\\\:}:\${line#*$'\\t'}")
  done
  if (( $#found )); then _describe nilo found; else _files; fi
}
compdef _nilo nilo
`,
  fish: `${HERE}
function __nilo_complete
    set -l words (commandline -opc)
    set -l current (commandline -ct)
    set -l found (nilo completion words $words[2..-1] "=$current" 2>/dev/null)
    if test (count $found) -gt 0
        printf '%s\\n' $found
    else
        __fish_complete_path "$current"
    end
end
complete -c nilo -f -a '(__nilo_complete)'
`,
  powershell: `${HERE}
Register-ArgumentCompleter -Native -CommandName nilo, nilo.cmd -ScriptBlock {
  param($word, $ast, $cursor)
  $line = $ast.ToString().PadRight($cursor - $ast.Extent.StartOffset).Substring(0, $cursor - $ast.Extent.StartOffset)
  $words = @($line -split '\\s+')
  $before = @($words | Select-Object -Skip 1 | Select-Object -SkipLast 1)
  $encoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    nilo completion words @before "=$($words[-1])" 2>$null | ForEach-Object {
      $value, $text = $_ -split "\`t", 2
      if (-not $text) { $text = $value }
      [System.Management.Automation.CompletionResult]::new($value, $value, 'ParameterValue', $text)
    }
  } catch { } finally { [Console]::OutputEncoding = $encoding }
}
`,
});

/** La línea que carga el guion, y dónde ponerla. La pone el propietario: su perfil no lo toca Nilo. */
const INSTALL = Object.freeze({
  bash: ["~/.bashrc", 'eval "$(nilo completion bash)"'],
  zsh: ["~/.zshrc", 'eval "$(nilo completion zsh)"'],
  fish: ["~/.config/fish/config.fish", "nilo completion fish | source"],
  powershell: ["$PROFILE", "nilo completion powershell | Out-String | Invoke-Expression"],
});

export const SHELLS = Object.freeze(Object.keys(SCRIPTS));

/** `nilo completion SHELL`: el guion. Sin intérprete, la línea que hay que poner en cada uno. */
export function completionScript(shell) {
  if (shell === undefined) return [t("Pon una de estas líneas, una sola vez, en el perfil de tu terminal y ábrela de nuevo:"), "",
    ...SHELLS.flatMap((name) => [`${name} (${INSTALL[name][0]})`, `  ${INSTALL[name][1]}`, ""])].join("\n");
  if (!SHELLS.includes(shell)) throw usageError(t`Argumento desconocido: ${shell}; los intérpretes de nilo completion son ${SHELLS.join(", ")}`);
  return SCRIPTS[shell];
}

/* ---------- Qué se ofrece ---------- */

const offered = () => Object.entries(COMMAND_GROUPS).filter(([group]) => group !== "interno").flatMap(([, names]) => names);

const project = async (words) => {
  const given = words.lastIndexOf("--project");
  return containingProject(given >= 0 && words[given + 1] ? words[given + 1] : ".");
};

/** Los nombres del propietario, cada lista de quien la lleva. */
const NAMES = Object.freeze({
  async accounts() {
    const [{ DEFAULT_ACCOUNT, namedAccounts }, { PROVIDER_IDS }] = await Promise.all([import("#autonomy/machine"), import("#agents/roles")]);
    return [...(await namedAccounts()).map((account) => account.key), ...PROVIDER_IDS.map((provider) => `${provider}:${DEFAULT_ACCOUNT}`)];
  },
  /** El nombre corto, y el entero si hay dos iguales. */
  async shortAccounts() {
    const keys = (await NAMES.accounts()).map((key) => [key, key.slice(key.indexOf(":") + 1)]);
    return keys.map(([key, name]) => (keys.filter(([, other]) => other === name).length > 1 ? key : name));
  },
  async ownProfiles(words) {
    const { listOwnProfiles } = await import("#agents/profile-store");
    const root = await project(words);
    const config = root ? await readJson(join(root, ".Nilo", "config.json")).catch(() => ({})) : {};
    return (await listOwnProfiles(config.agent_runtime ?? {})).map((profile) => profile.name);
  },
  async profiles(words) {
    const { MODEL_PROFILES } = await import("#agents/roles");
    return [...MODEL_PROFILES, ...await NAMES.ownProfiles(words)];
  },
  async initiatives(words) {
    const root = await project(words);
    return root ? (await readdir(harnessPaths(root).queue, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
  },
  async guides() { return [...(await import("#agents/guides")).GUIDE_TOPICS]; },
  async conversations() { return (await (await import("#chat/conversation")).listConversations()).map((conversation) => conversation.id); },
  async channels() { return (await import("#chat/channels")).CHANNELS.filter((channel) => !channel.trial).map((channel) => channel.id); },
  async commands() { return [...offered(), ...Object.keys(COMMAND_GROUPS)]; },
  async shells() { return SHELLS; },
});

/** Los argumentos sin flag que son un nombre conocido. */
const POSITIONAL = Object.freeze({ help: "commands", guide: "guides", completion: "shells", "account:use": "shortAccounts", "account:share": "shortAccounts", "account:remove": "shortAccounts", "account:connect": "shortAccounts", "chat:connect": "channels", "chat:disconnect": "channels", "chat:open": "conversations" });
const VALUES = Object.freeze({ "--account": "accounts", "--initiative": "initiatives", "--initiatives": "initiatives", "--profile": "profiles", "--from": { "profile:create": "profiles" }, "--name": { "profile:set": "ownProfiles", "profile:delete": "ownProfiles" } });

/** Los valores de una flag: los nombres que lleva o los que enumera la ayuda (`--scope global-health|integrity`). */
async function valuesOf(command, flag, words) {
  const source = typeof VALUES[flag] === "object" ? VALUES[flag][command] : VALUES[flag];
  const listed = usageEntries().filter((entry) => entry.name === command)
    .flatMap(({ syntax }) => [...syntax.matchAll(new RegExp(`${flag} ([\\w:-]+(?:\\|[\\w:-]+)+)`, "g"))].flatMap((match) => match[1].split("|"))).filter((value) => /^[a-z]/.test(value));
  const accounts = flag === "--executor" ? await NAMES.accounts() : [];
  return [...listed, ...accounts, ...(source ? await NAMES[source](words) : [])];
}

/**
 * Lo que puede seguir a `words`, donde la última es la que se está escribiendo:
 * `[valor, qué es]`. Un nombre con caracteres que la terminal pudiera entender
 * de otra forma no se ofrece.
 */
export async function candidates(words) {
  const current = words.at(-1);
  const [command, ...rest] = words.slice(0, -1);
  const summary = (name) => commandSummary(name);
  const matching = (values, describe = () => "") => [...new Set(values)].filter((value) => value.startsWith(current) && /^[\w.:-]+$/.test(value)).map((value) => [value, clip(describe(value), 72)]);
  // Con nada escrito, los que usa una persona; con el principio de uno, todos menos los internos.
  if (command === undefined) return matching(current ? offered() : COMMAND_GROUPS.diario.concat(COMMAND_GROUPS.instalacion).filter((name) => commandSummary(name, { featured: true })), summary);
  const previous = rest.at(-1);
  if (previous?.startsWith("--") && !Object.hasOwn(BOOLEAN_FLAGS, previous)) return matching(await valuesOf(command, previous, words));
  const names = POSITIONAL[command] && !rest.some((word) => !word.startsWith("--")) && !current.startsWith("-") ? matching(await NAMES[POSITIONAL[command]](words), command === "help" ? summary : undefined) : [];
  return names.length ? names : matching(acceptedFlags(command).filter((flag) => !rest.includes(flag)));
}

/** `nilo completion words PALABRA… =ACTUAL`: una línea por candidato. Un error no escribe nada en la pantalla de quien teclea. */
export async function completionLines(args) {
  const words = [...args.slice(0, -1), String(args.at(-1) ?? "=").replace(/^=/, "")];
  try { return (await candidates(words)).map(([value, text]) => (text ? `${value}\t${text}` : value)).join("\n"); } catch { return ""; }
}
