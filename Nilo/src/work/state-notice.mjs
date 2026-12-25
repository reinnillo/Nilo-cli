import { t, toAgent, toOwner } from "#core/texts";

/** Por qué `next` no dio el estado: lo que el hook vio, y no una frase, para decírselo a cada uno en su idioma. */
function reason({ command = "next", seconds, launch, code, detail, output }) {
  if (seconds !== undefined) return t`nilo ${command} no respondió en ${seconds} s, su presupuesto`;
  if (launch !== undefined) return t`nilo ${command} no arrancó: ${launch}`;
  if (output !== undefined) return output ? t`nilo ${command} no devolvió JSON: ${output}` : t`nilo ${command} no devolvió JSON: salida vacía`;
  return detail ? t`nilo ${command} terminó con código ${code}: ${detail}` : t`nilo ${command} terminó con código ${code}`;
}

/** Lo que el hook de contexto dice cuando no hay estado (S2, 9.0.0): al propietario y al agente, cada uno en el suyo (EN2, 1.8.0). */
export const stateUnavailable = (cause) => ({
  owner: toOwner(() => t`Nilo: no se pudo recalcular el estado (${reason(cause)}).`),
  agent: toAgent(() => reason(cause)),
});
