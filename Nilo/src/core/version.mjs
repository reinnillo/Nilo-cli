export const PRODUCT_NAME = "nilo-cli";
export const VERSION = "1.0.26";
/**
 * La línea de numeración de esta versión (L1, 1.0.22). La numeración empezó otra
 * línea en 1.0.22, que va después de 22.8.0: una release se ordena por su línea y,
 * dentro de ella, por semver (`#core/release-order`). Las de antes no tienen línea.
 */
export const RELEASE_LINE = "1";

/** Lo que el manifest de un proyecto dice del producto que lo instaló o lo subió. */
export function installedProduct() {
  return { name: PRODUCT_NAME, version: VERSION, release_line: RELEASE_LINE };
}
