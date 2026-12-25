/** Create a stable public error without coupling a domain to presentation. */
export function publicError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
