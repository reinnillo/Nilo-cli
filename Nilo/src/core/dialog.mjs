/**
 * Preguntar al propietario en su terminal (TR6, 1.7.3): sí o no, y una de varias.
 * `ui` es cómo se habla con él: `say` enseña bloques, `print` un texto ya hecho y
 * `ask` espera una línea, o falla con `CANCELLED` si lo deja con Ctrl+C.
 */

export const cancelled = (error) => error?.code === "CANCELLED";

/** Sí o no; Intro es lo que va en mayúscula. */
export async function confirm(ui, question, byDefault = true) {
  for (;;) {
    const answer = (await ui.ask(`${question} (${byDefault ? "S/n" : "s/N"}) `)).toLowerCase();
    if (!answer) return byDefault;
    if (["s", "si", "sí", "y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
    ui.say(["Contesta s o n."]);
  }
}

/** Una de varias, por su número: `options` son `[valor, texto]`. Intro es `byDefault` (1 es la primera), si la hay. */
export async function choose(ui, question, options, byDefault = null) {
  ui.say([question, ...options.map(([, label], index) => `  ${index + 1}. ${label}`)]);
  for (;;) {
    const answer = await ui.ask(`Elige del 1 al ${options.length}${byDefault ? ` (Intro: ${byDefault})` : ""}: `);
    const index = (answer === "" && byDefault ? byDefault : Number(answer)) - 1;
    if (options[index]) return options[index][0];
  }
}
