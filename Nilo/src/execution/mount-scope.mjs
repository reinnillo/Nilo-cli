import { isAbsolute, relative, resolve, sep } from "node:path";
import { readHarnessConfig } from "#install/install";

function staticPath(pattern) {
  if (typeof pattern !== "string" || !pattern.trim() || isAbsolute(pattern) || /\0/.test(pattern)) return null;
  const slash = pattern.trim().replaceAll("\\", "/");
  const wildcard = slash.search(/[*!?[]/);
  return wildcard < 0 ? slash : slash.slice(0, wildcard).replace(/\/$/, "") || ".";
}

function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

function configuredMounts(root, config) {
  return (config?.execution?.runners?.docker?.extra_mounts ?? [])
    .filter((entry) => typeof entry?.host_path === "string" && typeof entry.read_only === "boolean")
    .map((entry) => ({ ...entry, absolute: resolve(root, entry.host_path) }));
}

function scopePaths(item) {
  const unit = item.code_unit?.scope ?? {};
  return [
    ...((item.read_set ?? []).map((path) => ({ path, mode: "read" }))),
    ...((unit.read_paths ?? []).map((path) => ({ path, mode: "read" }))),
    ...((item.write_set ?? []).map((path) => ({ path, mode: "write" }))),
    ...((unit.write_paths ?? []).map((path) => ({ path, mode: "write" }))),
  ];
}

/**
 * Clasifica la superficie declarada sin configurar nada ni abrir Docker. Un
 * patrón interno no aparece; uno externo exige exactamente el mount y modo que
 * lo cubrirían. Las rutas ambiguas se tratan como déficit, nunca como permiso.
 */
export function mountScopeDeficits(root, config, items) {
  const mounts = configuredMounts(root, config);
  const deficits = [];
  for (const item of items) {
    const seen = new Set();
    for (const entry of scopePaths(item)) {
      const base = staticPath(entry.path);
      if (!base) continue;
      const target = resolve(root, base);
      if (contains(root, target)) continue;
      const mount = mounts.find((candidate) => contains(candidate.absolute, target));
      const code = !mount ? "EXTERNAL-MOUNT-REQUIRED"
        : entry.mode === "write" && mount.read_only ? "EXTERNAL-MOUNT-WRITE-REQUIRED" : null;
      if (!code) continue;
      const key = `${item.id}|${entry.mode}|${entry.path}|${code}`;
      if (!seen.has(key)) deficits.push({ unit_id: item.id, path: entry.path, mode: entry.mode, code,
        mount: mount ? { host_path: mount.host_path, read_only: mount.read_only } : null });
      seen.add(key);
    }
  }
  return deficits;
}

/** `--extra-mount` que cubriría el déficit; la ruta es la parte estática del patrón. */
export function mountFlagFor(deficit) {
  return `--extra-mount ${staticPath(deficit.path)}:${deficit.mode === "write" ? "read-write" : "read-only"}`;
}

export async function externalMountDiagnostics(root, items) {
  return mountScopeDeficits(root, await readHarnessConfig(root), items);
}
