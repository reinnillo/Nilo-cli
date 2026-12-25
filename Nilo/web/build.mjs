#!/usr/bin/env node
// Construye la página en `web/dist/`: node web/build.mjs. No la publica (ver web/README.md).
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installerOf, pageOf } from "./page.mjs";
import { TEXTS } from "./texts.mjs";

const WEB = import.meta.dirname;
const DIST = join(WEB, "dist");
const RELEASES = "https://api.github.com/repos/reinnillo/Nilo-cli/releases?per_page=100";

const { version } = JSON.parse(await readFile(join(WEB, "..", "package.json"), "utf8"));
const token = process.env.GITHUB_TOKEN;
const response = await fetch(RELEASES, { headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
// Sin saber qué descargas hay no se construye: saldría sin botón, o con uno viejo.
if (!response.ok) throw new Error(`GitHub no dijo qué descargas hay (${response.status})`);
const installer = installerOf(await response.json());

await rm(DIST, { recursive: true, force: true });
for (const [lang, { path }] of Object.entries(TEXTS)) {
  await mkdir(join(DIST, path), { recursive: true });
  await writeFile(join(DIST, path, "index.html"), pageOf(lang, { installer, version }));
}
for (const name of ["style.css", "img", "font"]) await cp(join(WEB, name), join(DIST, name), { recursive: true });
console.log(`${DIST}\nInstalador de Windows: ${installer?.version ?? "ninguno"}; versión de Nilo: ${version}`);
