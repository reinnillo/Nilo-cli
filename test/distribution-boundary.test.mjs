import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const prohibitedContent = [
  "reinnillo-labs/HARNESS",
  "gh release upload",
  "gh issue create",
];
const prohibitedPaths = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.github(\/|$)/i,
  /(^|\/)test(\/|$)/i,
  /workflows?(\/|$)/i,
  /(^|\/)(\.npmrc|\.netrc|id_rsa|credentials?)(\.|\/|$)/i,
  /(^|\/)(remotes?|upstream)(\.|\/|$)/i,
  /^templates\/(prompts|profiles\/(claude|codex))\/orchestrator\.md$/i,
];

function packedFiles() {
  const windows = process.platform === "win32";
  const raw = execFileSync(windows ? (process.env.ComSpec ?? "cmd.exe") : "npm", windows
    ? ["/d", "/s", "/c", "npm.cmd pack --dry-run --json"]
    : ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  const [pack] = JSON.parse(raw);
  return pack.files.map((entry) => entry.path);
}

test("el paquete consumidor no transporta una ruta al producto productor", async () => {
  const files = packedFiles();
  assert.ok(files.length > 0, "npm pack --dry-run debe listar el payload");

  for (const path of files) {
    assert.ok(!prohibitedPaths.some((pattern) => pattern.test(path)), `ruta prohibida en el payload: ${path}`);
    const content = await readFile(resolve(root, path), "utf8");
    for (const forbidden of prohibitedContent) {
      assert.equal(path.toLowerCase().includes(forbidden.toLowerCase()), false,
        `el nombre del archivo expone una referencia prohibida: ${forbidden}`);
    }
    for (const forbidden of prohibitedContent) {
      assert.equal(content.toLowerCase().includes(forbidden.toLowerCase()), false,
        `${path} expone una referencia prohibida: ${forbidden}`);
    }
  }
});

test("la documentación describe distribución unidireccional sin prometer bloquear una copia local", async () => {
  const [readme, releases] = await Promise.all([
    readFile(resolve(root, "README.md"), "utf8"),
    readFile(resolve(root, ".harness/docs/RELEASES.md"), "utf8"),
  ]);
  for (const document of [readme, releases]) {
    assert.match(document, /productor.{0,20}consumidor/is);
    assert.match(document, /copia (local|propia)/i);
  }
});
