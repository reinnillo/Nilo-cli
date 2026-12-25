/**
 * Un Nilo de Windows que trabaja dentro de WSL (CH6, 1.8.0) guarda rutas de Windows y
 * las usa en Linux. Quien lo pone a trabajar ahí deja en el entorno cómo se llama cada
 * cosa en cada lado (`HOST_ENV`); fuera de ahí, estas funciones no cambian nada.
 */
import { t } from "#core/texts";
export const HOST_ENV = "NILO_HOST";

const host = (env) => { try { return JSON.parse(env[HOST_ENV] ?? "null"); } catch { return null; } };

/** Una ruta de Windows vista desde Linux. `drives` es donde están sus discos (`/mnt/`); `distro`, la distribución, que se ve a sí misma sin rodeos. */
export function hostPath(path, { drives, distro }) {
  const text = String(path);
  const [, letter, rest] = /^([A-Za-z]):[\\/]*(.*)$/s.exec(text) ?? [];
  if (letter) return `${drives}${letter.toLowerCase()}/${rest.replaceAll("\\", "/")}`.replace(/\/$/, "");
  const [, name, inner] = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)[\\/]*(.*)$/is.exec(text) ?? [];
  if (name) return name.toLowerCase() === String(distro).toLowerCase() ? `/${inner.replaceAll("\\", "/")}` : null;
  return /^\\\\/.test(text) ? null : text;
}

/** Lo que se guardó en el otro lado, para usarlo en éste. */
export const fromHost = (path, env = process.env) => { const known = host(env); return known && typeof path === "string" ? hostPath(path, known) ?? path : path; };
/** Cómo se llama esta carpeta de proyecto en lo que se guarda. */
export const storedRoot = (root, env = process.env) => { const known = host(env); return known?.root && known.here === root ? known.root : root; };
/** Dónde está esto, para decírselo al propietario detrás de «en ese equipo». */
export const placeOf = (env = process.env) => { const known = host(env); return known ? t`, dentro de WSL (${known.distro})` : ""; };
export const insideHost = (env = process.env) => host(env) !== null;
