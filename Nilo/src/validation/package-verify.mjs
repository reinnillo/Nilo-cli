import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vendorProblems } from "#view/vendor";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
/**
 * Lo que el paquete no puede llevar: el repo del productor, los comandos que publican
 * en él y, desde 1.0.22 (U1), el canal privado de descarga, que ya nadie puede usar:
 * Nilo se instala y se actualiza desde npm.
 */
const prohibitedContent = ["reinnillo-labs/" + "HARNESS", "gh release " + "upload", "gh issue " + "create", "gh release " + "download"];

/** La primera referencia prohibida que lleva un fichero del paquete, por su ruta o su contenido, o null. */
export function forbiddenReference(path, content) {
  const haystacks = [path.toLowerCase(), content.toLowerCase()];
  return prohibitedContent.find((forbidden) => haystacks.some((text) => text.includes(forbidden.toLowerCase()))) ?? null;
}
const prohibitedPaths = [
  /(^|\/)\.git(\/|$)/i, /(^|\/)\.github(\/|$)/i, /(^|\/)test(\/|$)/i, /workflows?(\/|$)/i,
  /(^|\/)(\.npmrc|\.netrc|id_rsa|credentials?)(\.|\/|$)/i, /(^|\/)(remotes?|upstream)(\.|\/|$)/i,
];

function packedFiles() {
  const windows = process.platform === "win32";
  const raw = execFileSync(windows ? (process.env.ComSpec ?? "cmd.exe") : "npm", windows
    ? ["/d", "/s", "/c", "npm.cmd pack --dry-run --json --ignore-scripts"]
    : ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8", windowsHide: true });
  const [pack] = JSON.parse(raw);
  return pack.files.map((entry) => entry.path);
}

export async function verifyPackage() {
  const files = packedFiles();
  if (!files.length) throw new Error("PACKAGE_EMPTY");
  for (const path of files) {
    if (prohibitedPaths.some((pattern) => pattern.test(path))) throw new Error(`PACKAGE_PATH_FORBIDDEN: ${path}`);
    const forbidden = forbiddenReference(path, await readFile(resolve(root, path), "utf8"));
    if (forbidden) throw new Error(`PACKAGE_CONTENT_FORBIDDEN: ${path} (${forbidden})`);
  }
  // Las librerías de terceros de la vista (R1, 22.3.0): cada una casa con su sha256 y va en el tarball.
  const vendorPrefix = "assets/view/vendor/";
  const packed = new Set(files.filter((path) => path.startsWith(vendorPrefix)).map((path) => path.slice(vendorPrefix.length)));
  const problems = await vendorProblems(resolve(root, vendorPrefix), { packed });
  if (problems.length) throw new Error(`PACKAGE_VENDOR_INVALID: ${problems.join("; ")}`);
  return { files: files.length, vendor: packed.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verifyPackage();
