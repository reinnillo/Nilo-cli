import { existsSync } from "node:fs";

/**
 * El hecho de estar dentro del encierro de un turno de chat (CH2, 1.7.5). Lo pone el
 * encierro (`#chat/wall`) en `/run`, donde fuera sólo escribe el administrador: no es
 * una variable de entorno, que cualquier proceso se pone a sí mismo.
 *
 * Vive aquí porque lo pregunta quien no conoce el chat: quien lanza otra CLI (un
 * sandbox dentro de otro no arranca) y lo que es sólo del propietario.
 */
export const WALL_FACT = "/run/nilo/wall";

export const insideWall = () => process.platform === "linux" && existsSync(WALL_FACT);
