import { join } from "node:path";
import { withLock } from "#core/lock";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { sameText, t } from "#core/texts";
import { AUTHORIZE, DENY, PROJECT_GATE, addQuestions, answerQuestions, readHumanGate } from "#work/human-gate";

/**
 * La autorización de un comando que actúa fuera de la máquina (AC0, 1.5.0).
 *
 * Única regla de Nilo para «el propietario autorizó este comando»: la pregunta
 * vive en el gate del proyecto (`PROJECT_GATE`, que no se archiva con ninguna
 * initiative), la clave de la pregunta lleva la huella sha256 del comando, y la
 * respuesta afirmativa se copia a `authorized_by` dentro del objeto de config
 * que diga el llamador, para que el gate pueda seguir creciendo. Un comando
 * distinto tiene otra huella: no hereda la autorización del anterior.
 *
 * Cada llamador nombra su ámbito (`scope`, que prefija la clave de la pregunta)
 * y dónde guarda su autorización (`configPath`, la ruta del objeto de config).
 * Nada más decide aquí: el despliegue, la persona de prueba o una sonda usan la
 * misma regla con su propio estado.
 */

/** Quién contestó una pregunta que se retiró sola. */
const WITHDRAWN = "nilo";

/** La clave de la pregunta del gate para un comando de un ámbito. */
export const authorizationKey = (scope, command) => `${scope}:${sha256(command).slice(0, 16)}`;

const at = (object, path) => path.reduce((value, key) => (value && typeof value === "object" ? value[key] : undefined), object);

function withAuthorizedBy(config, path, authorizedBy) {
  if (!path.length) throw new Error(t("AUTHORIZED-COMMAND-PATH: la autorización necesita la ruta de su objeto de config"));
  const [key, ...rest] = path;
  const current = config?.[key] && typeof config[key] === "object" ? config[key] : {};
  return { ...config, [key]: rest.length ? withAuthorizedBy(current, rest, authorizedBy) : { ...current, authorized_by: authorizedBy } };
}

/**
 * La autorización guardada en config que sigue valiendo para `command`, o null.
 * Lo usa quien reescribe su objeto de config para no perder la de ese comando.
 */
export function carriedAuthorization(config, configPath, command) {
  const authorizedBy = at(config, [...configPath, "authorized_by"]);
  return authorizedBy?.command_sha256 === sha256(String(command ?? "").trim()) ? authorizedBy : null;
}

/**
 * Estado de la autorización de `command`: `unconfigured` (sin comando),
 * `authorized`, `denied`, `pending` (la pregunta espera al propietario) o
 * `unasked`. Si la respuesta afirmativa aún no está en config, la copia.
 */
export async function commandAuthorization(root, { scope, command, configPath }) {
  const current = typeof command === "string" ? command.trim() : "";
  if (!current) return { status: "unconfigured" };
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  const fingerprint = sha256(current);
  const stored = at(config, [...configPath, "authorized_by"]);
  if (stored?.command_sha256 === fingerprint) return { status: "authorized", ...stored };
  // La que Nilo retiró porque la orden cambió no la contestó nadie.
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => entry.key === authorizationKey(scope, current) && entry.answer?.via !== WITHDRAWN).at(-1);
  if (!question) return { status: "unasked" };
  if (!question.answer) return { status: "pending", question_id: question.id };
  if (!sameText(question.answer.choice, AUTHORIZE)) return { status: "denied", question_id: question.id, note: question.answer.note ?? null };
  const authorizedBy = { command_sha256: fingerprint, question_id: question.id, answered_at: question.answer.answered_at };
  await writeJsonAtomic(file, withAuthorizedBy(config, configPath, authorizedBy));
  return { status: "authorized", ...authorizedBy };
}

/**
 * Exige el permiso de `command` y, si falta, lo pregunta y falla diciendo dónde. Lo
 * desatendido usa un permiso que ya existe; no lo pide.
 */
export async function requireCommandAuthorization(root, { scope, command, configPath, what, header, question, env = process.env }) {
  const authorization = await commandAuthorization(root, { scope, command, configPath });
  if (authorization.status === "authorized") return authorization;
  if (authorization.status === "denied") throw new Error(t`HUMAN-GATE-DENIED: el propietario no autorizó ${what} (${authorization.question_id}); no se ejecutó nada`);
  if (env[UNATTENDED_ENV]) throw new Error(t`HUMAN-GATE-AUTHORIZATION-PENDING: ${what} espera el permiso del propietario y una sesión desatendida no lo pide; no se ejecutó nada`);
  const { id } = await askCommandAuthorization(root, { scope, command, header, question });
  throw new Error(t`HUMAN-GATE-AUTHORIZATION-PENDING: ${what} espera el permiso del propietario (${id} del gate del proyecto); no se ejecutó nada. Pregúntalo: nilo human-gate:list --initiative ${PROJECT_GATE}`);
}

/**
 * Gasta el sí del propietario a una orden suelta, que vale una vez, o abre la pregunta:
 * `{ authorized: true }` o `{ question }`. Con `ask: false` sólo mira si hay uno sin gastar. Con candado: dos intentos a la vez no gastan el mismo sí.
 */
export const spendAuthorization = (root, { scope, command, ask = true, ...asked }) => withLock(harnessPaths(root).locks, "delicate-orders", async () => {
  const path = join(harnessPaths(root).runtime, "delicate-orders.json");
  const used = (await exists(path)) ? await readJson(path) : [];
  const last = (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => entry.key === authorizationKey(scope, command)).at(-1);
  if (last && sameText(last.answer?.choice, AUTHORIZE) && !used.includes(last.id)) {
    await writeJsonAtomic(path, [...used, last.id]);
    return { authorized: true };
  }
  if (!ask) return { authorized: false };
  return { question: await askCommandAuthorization(root, { scope, command, ...asked }) };
});

/** Añade al gate del proyecto la pregunta de `command`, si no hay una sin responder. Devuelve la pregunta. */
export async function askCommandAuthorization(root, { scope, command, header, question, order = null }) {
  const key = authorizationKey(scope, command.trim());
  // La de una sola orden no retiene trabajo: lo único que espera es ella.
  const pending = (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => !entry.answer && entry.key?.startsWith(`${scope}:`));
  const existing = pending.find((entry) => entry.key === key);
  if (existing) return existing;
  // La orden configurada cambió antes de que contestara: la pregunta de la anterior ya no autoriza nada y se retira.
  if (!order && pending.length) await answerQuestions(root, PROJECT_GATE, pending.map(({ id }) => ({ question_id: id, choice: DENY, note: t("La orden cambió antes de que la contestaras: pregunta retirada.") })), { via: WITHDRAWN });
  const gate = await addQuestions(root, PROJECT_GATE, [{ kind: "authorization", header, question, key, ...(order ? { order, retains: false } : {}) }],
    { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
  return gate.questions.at(-1);
}
