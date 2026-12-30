import { BOOLEAN_FLAGS } from "#cli/arguments";
import { contractGaps, usageContracts } from "#cli/usage";
import { noteForImprove } from "#core/improve-ledger";
import { humanReads, render, terminal } from "#core/terminal";
import { t } from "#core/texts";

/**
 * Errores para agentes (E1): el código, lo que falta y el comando que lo arregla.
 *
 * Un agente que sólo recibe `ERROR: <prosa>` tiene que leerla para saber si le
 * falta una flag, si chocó con un gate o si otro tiene el claim, y cada lectura
 * es un intento más. La clase decide el código de salida en los dos modos; el
 * JSON sólo se emite si se pide, para que la salida de texto no cambie.
 */
export const EXIT_CODES = Object.freeze({ usage: 2, gate: 3, claim: 4, infrastructure: 5, other: 1 });

// Sólo códigos, que no se traducen: la clase de una frase la dice quien lanza el error (`core/error-class.mjs`).
const CLAIM_ERROR = /CLAIM-CONFLICT|ACTOR-CLAIM-(?:MISMATCH|INACTIVE)|EXECUTION-CLAIM-IDENTITY-MISMATCH/;
const INFRASTRUCTURE_ERROR = /\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|EADDRINUSE|ENOSPC)\b|INFRASTRUCTURE|CODEX-SANDBOX/;
const GATE_ERROR = /AUTHORITY|GRANT-|APPROVAL|AUTHORIZ|FORBIDDEN|OWNER-|AUDITOR-|AUDIT-NO-CANDIDATE|EXECUTION-CLAIM-|HISTORY-AUDITOR|CONFIGURATION-REQUIRED|RELEASE-|SENSITIVE-|DRIFT/;

function missingFlags(args) {
  const [name, ...rest] = args.filter((arg) => arg !== "--json-errors");
  const contracts = usageContracts().get(name);
  if (!contracts) return [];
  return contractGaps(contracts, new Set(rest.filter((arg) => arg.startsWith("--")).map((arg) => arg.slice(2))));
}

/** El comando que el propio mensaje propone, si propone uno: entre backticks o tras "nilo". */
function fixFrom(message) {
  const quoted = /`(nilo [^`]+)`/.exec(message)?.[1];
  if (quoted) return quoted.trim();
  const start = message.search(/\bnilo [a-z][a-z0-9:-]*/);
  if (start === -1) return null;
  const tokens = message.slice(start).split(/\s+/);
  const command = tokens.slice(0, 2);
  for (let index = 2; index < tokens.length; index += 1) {
    const token = tokens[index].replace(/[,;.)]+$/, "");
    const previous = command.at(-1);
    if (token.startsWith("--")) command.push(token);
    else if (previous.startsWith("--") && !Object.hasOwn(BOOLEAN_FLAGS, previous) && token) command.push(token);
    else break;
    if (tokens[index] !== token) break;
  }
  return command.join(" ");
}

/** Lo que el sistema niega a una orden de Nilo dentro del encierro de Codex, dicho con su salida (CD3, 1.8.6) y no con un `EPERM`. */
function confined(error, env) {
  if (!env.CODEX_THREAD_ID || !["EPERM", "EACCES", "EROFS"].includes(error?.code)) return null;
  return t`CODEX-SANDBOX: el encierro de Codex no deja a esta orden de Nilo ${error.syscall ?? "?"}${error.path ? ` ${error.path}` : ""}. Lánzala sola, sin otra orden, tubería, redirección ni variable: así corre fuera del encierro. Si ya iba sola, el propietario tiene que confiar en este proyecto en Codex y abrir otra conversación (nilo doctor dice qué falta)`;
}

export function describeCliError(error, args = [], { env = process.env } = {}) {
  const message = confined(error, env) ?? (error instanceof Error ? error.message : String(error));
  const missing = missingFlags(args);
  const klass = error?.errorClass === "usage" || (missing.length && !GATE_ERROR.test(message)) ? "usage"
    : error?.errorClass ?? (CLAIM_ERROR.test(message) ? "claim"
      : INFRASTRUCTURE_ERROR.test(message) ? "infrastructure"
        : GATE_ERROR.test(message) ? "gate" : "other");
  const code = error?.code && typeof error.code === "string" && !/^E[A-Z]+$/.test(error.code) ? error.code
    : /^([A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+)(?::|$)/.exec(message)?.[1]
      ?? { usage: "CLI-USAGE", claim: "CLAIM-CONFLICT", infrastructure: "INFRASTRUCTURE", gate: "GATE", other: "ERROR" }[klass];
  return { code, message, missing, fix: fixFrom(message), class: klass, exit_code: EXIT_CODES[klass] };
}

/** El error para una persona (TR3, 1.7.3): qué pasó, lo que falta y, si se sabe, la orden que lo arregla. */
const personError = ({ message, missing, fix }, ui) => render([{ status: "fail", text: message },
  missing.length ? t`Falta: ${missing.join(", ")}` : null, fix ? { next: fix } : null], ui);

/** Frontera de la CLI: escribe el error en el modo pedido y fija el código de salida. */
export function reportCliError(error, args = [], { stream = process.stderr, env = process.env } = {}) {
  const report = describeCliError(error, args, { env });
  noteForImprove({ command: args[0], code: report.code }, { env });
  if (args.includes("--json-errors") || env.NILO_JSON_ERRORS === "1") {
    const { code, message, missing, fix } = report;
    stream.write(`${JSON.stringify({ error: { code, message, missing, fix } })}\n`);
  } else if (humanReads(stream, env) && !args.includes("--json")) stream.write(`${personError(report, terminal(stream, { env }))}\n`);
  else stream.write(`ERROR: ${report.message}\n`);
  process.exitCode = report.exit_code;
  return report;
}
