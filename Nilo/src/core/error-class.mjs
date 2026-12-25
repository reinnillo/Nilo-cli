/**
 * De qué clase es un error, dicho por quien lo lanza (EN1, 1.8.0): la clase decide el código de salida, y sacarla de la
 * frase ataba lo que Nilo hace al idioma en que lo cuenta. Los códigos (`CLAIM-CONFLICT`, `ENOENT`) no se traducen y
 * siguen diciendo su clase solos, en `src/cli/errors.mjs`.
 */
const classed = (errorClass) => (message) => Object.assign(new Error(message), { errorClass });

/** Lo que se pidió está mal escrito o incompleto. */
export const usageError = classed("usage");
/** Otro tiene la unit reservada, o quien habla no la tiene. */
export const claimError = classed("claim");
/** Falló algo de la máquina, como git, y no lo que se pidió. */
export const infrastructureError = classed("infrastructure");
