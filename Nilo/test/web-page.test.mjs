import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { ADDRESS, installerOf, pageOf } from "../web/page.mjs";
import { TEXTS } from "../web/texts.mjs";

/** WEB1 (1.8.0): la página de Nilo, para quien no programa. */
const WEB = join(import.meta.dirname, "..", "web");
const file = (name, size = 128_000_000) => ({ name, size, browser_download_url: `https://github.com/reinnillo/Nilo-cli/releases/download/x/${name}` });
const release = (version, names = [], extra = {}) => ({ tag_name: `nilo@${version}`, draft: false, prerelease: false, assets: names.map((name) => file(name)), ...extra });
const installer = { version: "1.3.0", url: "https://github.com/reinnillo/Nilo-cli/releases/download/x/nilo-1.3.0-windows-x64.exe", size: 128 };

test("el botón de Windows va a la última descarga que trae instalador, aunque haya versiones después", () => {
  const exe = (version) => [`nilo-${version}-windows-x64.exe`, `nilo-${version}-windows-x64.exe.sha256`];
  const found = installerOf([release("1.9.0", exe("1.9.0"), { draft: true }), release("1.8.1", exe("1.8.1"), { prerelease: true }), release("1.8.0", ["nilo-cli-1.8.0.tgz", "nilo-1.8.0-linux-x86_64.AppImage"]), release("1.4.0", exe("1.4.0")), release("1.3.0", exe("1.3.0"))]);
  assert.deepEqual([found.version, found.size], ["1.4.0", 128]);
  assert.match(found.url, /nilo-1\.4\.0-windows-x64\.exe$/, "el programa, no su huella");
  assert.equal(installerOf([release("1.8.0", ["nilo-cli-1.8.0.tgz"])]), null);
});

test("dice cómo ponerlo al día sólo si el instalador es anterior, y sin instalador da la orden", () => {
  for (const lang of Object.keys(TEXTS)) {
    const old = pageOf(lang, { installer, version: "1.8.0" });
    assert.ok(old.includes(`href="${installer.url}"`), lang);
    assert.match(old, /nilo update --apply/);
    assert.doesNotMatch(pageOf(lang, { installer, version: "1.3.0" }), /nilo update/);
    const none = pageOf(lang, { installer: null, version: "1.8.0" });
    assert.doesNotMatch(none, /\.exe|undefined|null/);
    assert.equal(none.match(/npx nilo-cli/g).length, 2);
  }
});

test("no lleva JavaScript ni pide nada a otro sitio, y lo que nombra existe", async () => {
  for (const [lang, { path }] of Object.entries(TEXTS)) {
    const html = pageOf(lang, { installer, version: "1.8.0" });
    assert.doesNotMatch(html, /<script|<iframe|\son\w+=|javascript:|style="/i);
    assert.match(html, /content="default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'"/);
    // Lo que el navegador pide solo: imágenes, estilos, letra e icono.
    const asked = [...html.matchAll(/<(?:img|link)\b[^>]*>/g)].map(([tag]) => tag).filter((tag) => !/rel="(?:canonical|alternate)"/.test(tag)).map((tag) => /(?:src|href)="([^"]+)"/.exec(tag)[1]);
    assert.ok(asked.length > 6);
    for (const url of asked) {
      assert.doesNotMatch(url, /^(?:https?:)?\/\//, url);
      assert.ok(existsSync(join(WEB, path, url).replace(/([\\/])es[\\/]\.\.[\\/]/, "$1")), `${lang}: ${url}`);
    }
    assert.ok(existsSync(join(WEB, "img", new RegExp(`${ADDRESS}img/([\\w.-]+)`).exec(html)[1])));
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), id);
    for (const [tag] of html.matchAll(/<img\b[^>]*>/g)) assert.match(tag, /alt="[^"]{12,}"/);
  }
  const css = await readFile(join(WEB, "style.css"), "utf8");
  for (const [, url] of css.matchAll(/url\(([^)]+)\)/g)) assert.ok(existsSync(join(WEB, url)), url);
  assert.doesNotMatch(css, /@import|https?:/);
});

test("los dos idiomas dicen lo mismo y se enlazan entre sí", () => {
  const shape = (value) => (Array.isArray(value) ? value.map(shape) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inside]) => [key, key === "image" && /^\w+$/.test(inside) ? inside : shape(inside)])) : typeof value);
  assert.deepEqual(shape(TEXTS.es), shape(TEXTS.en));
  assert.doesNotMatch(JSON.stringify(TEXTS.en), /[áéíóúñ¿¡«»](?!ol)/i);
  assert.deepEqual([TEXTS.en.other.href, TEXTS.es.other.href], ["es/", "../"]);
});

test("no viaja en el paquete, y sólo se publica cuando alguien lo pide", async () => {
  assert.ok(!packageJson.files.some((entry) => /^(?:web|\.github|\*)/.test(entry)));
  const workflow = await readFile(join(WEB, "..", ".github", "workflows", "web.yml"), "utf8");
  assert.match(workflow, /^on: workflow_dispatch$/m);
  assert.doesNotMatch(workflow, /^\s*(?:push|schedule|release|pull_request)\w*:/m);
});
