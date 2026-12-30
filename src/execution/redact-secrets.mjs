/**
 * Claves cuyo valor es el secreto entero. `authorization` NO está aquí: su
 * valor es `<esquema> <credencial>`, y la regla clave-valor tomaría el esquema
 * por valor. Tiene regla propia, más abajo.
 */
const SECRET_KEYS = "api[_-]?key|apikey|token|secret(?:[_-](?:access[_-])?key)?|password|passwd";

/** En JSON el valor sí está delimitado por comillas, así que `authorization` sí entra. */
const JSON_SECRET_KEYS = `${SECRET_KEYS}|authorization`;

/**
 * Valor completo de una cabecera `Authorization`, esquema incluido.
 *
 * Antes `authorization` vivía en SECRET_KEYS y la regla clave-valor tomaba la
 * primera palabra —el esquema— por valor, dejando la credencial detrás:
 * `Authorization: [REDACTADO] dXNlcjpwYXNz`. Eso es peor que no redactar,
 * porque la marca afirma una redacción que no ocurrió. El arreglo anterior
 * atacó la instancia (`Bearer`) en vez de la raíz, así que `Basic`, `Token`,
 * `ApiKey` y `Digest` seguían filtrando. Aquí se consume el valor entero, sea
 * cual sea el esquema, sin enumerar esquemas.
 *
 * El valor termina en fin de línea o en la comilla que lo cierra, no en el
 * primer espacio: así `curl -H "Authorization: ..." https://api.example.com`
 * y `"Authorization: ...": HTTP/1.1 401` conservan la URL y el código, que son
 * la evidencia útil. El separador usa `[ \t]` y no `\s` para que un
 * `Authorization:` sin valor no se coma la línea siguiente.
 *
 * Digest necesita una pasada previa: sus parámetros contienen comillas que no
 * delimitan la cabecera. El patrón consume la lista RFC de auth-param completa
 * y deja fuera la comilla del argumento shell que pueda envolverla.
 */
const DIGEST_AUTHORIZATION_VALUE = /\b(authorization)([ \t]*[:=][ \t]*)digest[ \t]+[!#$%&'*+\-.^_`|~0-9A-Za-z]+[ \t]*=[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*,[ \t]*[!#$%&'*+\-.^_`|~0-9A-Za-z]+[ \t]*=[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[!#$%&'*+\-.^_`|~0-9A-Za-z]+))*/gi;
const AUTHORIZATION_VALUE = /\b(authorization)([ \t]*[:=][ \t]*)[^\r\n"']*/gi;

/**
 * Redacción por patrón antes de persistir. Es una red de seguridad, no una
 * garantía: sólo cubre las formas listadas, así que no sustituye a no meter
 * secretos en el entorno ni en la salida del comando de aceptación.
 */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return text;
  // El JSON va primero: deja `"authorization": "[REDACTADO]"`, forma que la
  // regla de cabecera ya no puede volver a tocar (tras la clave viene `"`, no
  // `:`), así que la función sigue siendo idempotente.
  return text
    .replace(new RegExp(`("(?:[\\w-]*[_-])?(?:${JSON_SECRET_KEYS})"\\s*:\\s*")[^"]*(")`, "gi"), "$1[REDACTADO]$2")
    .replace(DIGEST_AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    .replace(AUTHORIZATION_VALUE, "$1$2[REDACTADO]")
    // También con prefijo (AM3, 1.8.2): una prueba imprime su entorno como `API_TOKEN=`, y el guion bajo no separa palabras.
    .replace(new RegExp(`(?<![A-Za-z0-9])(${SECRET_KEYS})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;]+)`, "gi"), "$1$2[REDACTADO]");
}
