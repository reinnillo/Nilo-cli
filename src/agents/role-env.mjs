// Lo que el entorno y la entrada de un hook dicen de quien trabaja. Aparte de `roles.mjs` porque un hook que corre en cada
// herramienta (`#agents/memory-touch`) no puede esperar a que se cargue lo demás.

/**
 * La variable de entorno del proceso de un agente externo, con el id de su run
 * (E3, 21.2.0). Los hooks de orquestación no actúan con ella: el proceso arranca
 * en el proyecto y cargaría el adaptador y los hooks del orchestrator.
 */
export const EXTERNAL_ENV = "NILO_EXTERNAL_RUN";

/**
 * El `agent_id` del rol que ejecuta un run de rol (E2, 22.5.0), en el entorno de
 * su CLI y de los hooks que ésta lanza: el gate, la guarda de Git, el claim y
 * las credenciales lo tratan como al subagente de su delegación. Lo pone Nilo al
 * lanzar el run, desde la delegación.
 */
export const ROLE_AGENT_ENV = "NILO_ROLE_AGENT";

/** Quién llama en un hook: el `agent_id` del subagente que da el host o, en un run de rol, el de su delegación. */
export const hookAgentId = (input = {}, env = process.env) => (typeof input.agent_id === "string" && input.agent_id ? input.agent_id : env[ROLE_AGENT_ENV] || null);
