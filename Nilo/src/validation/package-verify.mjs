import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vendorProblems } from "#view/vendor";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const prohibitedContent = ["reinnillo-labs/" + "HARNESS", "gh release " + "upload", "gh issue " + "create"];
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
    const content = await readFile(resolve(root, path), "utf8");
    for (const forbidden of prohibitedContent) {
      if (path.toLowerCase().includes(forbidden.toLowerCase()) || content.toLowerCase().includes(forbidden.toLowerCase())) {
        throw new Error(`PACKAGE_CONTENT_FORBIDDEN: ${path}`);
      }
    }
  }
  // Las librerías de terceros de la vista (R1, 22.3.0): cada una casa con su sha256 y va en el tarball.
  const vendorPrefix = "assets/view/vendor/";
  const packed = new Set(files.filter((path) => path.startsWith(vendorPrefix)).map((path) => path.slice(vendorPrefix.length)));
  const problems = await vendorProblems(resolve(root, vendorPrefix), { packed });
  if (problems.length) throw new Error(`PACKAGE_VENDOR_INVALID: ${problems.join("; ")}`);
  return { files: files.length, vendor: packed.size };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await verifyPackage();
