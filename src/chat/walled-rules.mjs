import { SECRET_RULES } from "#chat/secrets";

/**
 * Lo que puede un agente de Claude dentro del encierro de un turno de chat (EN7, 1.8.4). No se le pregunta nada: el límite
 * es el encierro. Los ficheros con claves se niegan a sus herramientas de lectura, que es una regla y no un muro: el muro los
 * tapa (EV1, 1.8.0). Las reciben la sesión con la que habla el propietario y los roles que salen de ella en su propio proceso;
 * sólo la sesión encarga trabajo a otros (`delegates`).
 */
const WORK = Object.freeze(["Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Skill", "TodoWrite"]);

export const walledPermissions = ({ delegates = false } = {}) => (delegates ? { allow: [...WORK, "Agent"], deny: [...SECRET_RULES] }
  : { allow: [...WORK], deny: ["Agent", "Task", ...SECRET_RULES] });
