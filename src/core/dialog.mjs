/**
 * Preguntar al propietario en su terminal (TR6, 1.7.3): sí o no, y una de varias.
 * `ui` es cómo se habla con él: `say` enseña bloques, `print` un texto ya hecho y
 * `ask` espera una línea, o falla con `CANCELLED` si lo deja con Ctrl+C. Una cara con botones
 * (la página, CV1, 1.8.0) trae su `confirm`, y `signal` si se puede dejar a medias.
 */

import { t } from "#core/texts";
export const cancelled = (error) => error?.code === "CANCELLED";

/** El motivo de un fallo para quien no lee registros: sin el código con que se guarda. */
export const plainReason = (message) => { const text = String(message).replace(/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+: /, ""); return text.charAt(0).toUpperCase() + text.slice(1); };

/** Falla si quien contestaba lo dejó a medias: entre una espera y otra, nadie más se lo diría. */
export function assertAttending(signal) {
  if (signal?.aborted) throw Object.assign(new Error("CANCELLED"), { code: "CANCELLED" });
}

/** Sí o no; Intro es lo que va en mayúscula. */
export async function confirm(ui, question, byDefault = true) {
  if (ui.confirm) return ui.confirm(question);
  for (;;) {
    const answer = (await ui.ask(`${question} (${byDefault ? t("S/n") : t("s/N")}) `)).toLowerCase();
    if (!answer) return byDefault;
    if (["s", "si", t("sí"), "y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
    ui.say([t("Contesta s o n.")]);
  }
}

/** Una de varias, por su número: `options` son `[valor, texto]`. Intro es `byDefault` (1 es la primera), si la hay. */
export async function choose(ui, question, options, byDefault = null) {
  ui.say([question, ...options.map(([, label], index) => `  ${index + 1}. ${label}`)]);
  for (;;) {
    const answer = await ui.ask(t`Elige del 1 al ${options.length}${byDefault ? t` (Intro: ${byDefault})` : ""}: `);
    const index = (answer === "" && byDefault ? byDefault : Number(answer)) - 1;
    if (options[index]) return options[index][0];
  }
}
