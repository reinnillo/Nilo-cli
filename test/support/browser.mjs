import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { pageTexts } from "#view/bundle";

/**
 * Lo mínimo para probar el JS de navegador de la vista en Node, sin
 * dependencias: carga sus ficheros en un contexto propio, como los concatena
 * el bundle, y un DOM falso que se construye a mano con `h()`.
 */

const ASSETS = new URL("../../assets/view/js/", import.meta.url);

/** Carga `names` (relativos a `assets/view/js/`) y devuelve los nombres pedidos de su ámbito. */
export async function loadScripts(names, exported, globals = {}) {
  const code = [await pageTexts(), ...await Promise.all(names.map((name) => readFile(new URL(name, ASSETS), "utf8")))].join("\n");
  const context = vm.createContext({ console, setTimeout, clearTimeout, ...globals });
  return vm.runInContext(`"use strict";\n${code}\n;({ ${exported.join(", ")} })`, context);
}

class FakeElement {
  constructor(tag, attributes = {}, children = []) {
    this.tagName = tag.toUpperCase();
    this.attributeList = Object.entries(attributes).map(([name, value]) => ({ name, value: String(value) }));
    this.children = [];
    this.parentNode = null;
    this.text = "";
    for (const child of children) {
      if (typeof child === "string") this.text += child;
      else this.appendChild(child);
    }
  }
  get attributes() { return this.attributeList.map((entry) => ({ ...entry })); }
  getAttribute(name) { return this.attributeList.find((entry) => entry.name === name)?.value ?? null; }
  hasAttribute(name) { return this.attributeList.some((entry) => entry.name === name); }
  setAttribute(name, value) {
    const found = this.attributeList.find((entry) => entry.name === name);
    if (found) found.value = String(value); else this.attributeList.push({ name, value: String(value) });
  }
  removeAttribute(name) { this.attributeList = this.attributeList.filter((entry) => entry.name !== name); }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  appendChild(node) { return this.insertBefore(node, null); }
  insertBefore(node, reference) {
    node.remove();
    const index = reference ? this.children.indexOf(reference) : this.children.length;
    this.children.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  /** Los `data-*` en camelCase, como `dataset`. */
  get dataset() {
    return Object.fromEntries(this.attributeList.filter(({ name }) => name.startsWith("data-"))
      .map(({ name, value }) => [name.slice(5).replace(/-(\w)/g, (_, letter) => letter.toUpperCase()), value]));
  }
  /** Sólo selectores de atributo, `[name]` y `[name~="value"]`, que es lo que usa la vista con este DOM. */
  matches(selector) {
    const [, name, word] = /^\[([\w-]+)(?:~="([^"]*)")?\]$/.exec(selector) ?? [];
    if (!name) throw new Error(`selector no soportado por el DOM falso: ${selector}`);
    return this.hasAttribute(name) && (word === undefined || this.getAttribute(name).split(/\s+/).includes(word));
  }
  closest(selector) {
    for (let at = this; at; at = at.parentNode) if (at.matches?.(selector)) return at;
    return null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  get outerHTML() {
    const attributes = this.attributeList.map(({ name, value }) => (value === "" ? ` ${name}` : ` ${name}="${value}"`)).join("");
    const tag = this.tagName.toLowerCase();
    return `<${tag}${attributes}>${this.text}${this.children.map((child) => child.outerHTML).join("")}</${tag}>`;
  }
}

/** Un elemento falso: `h("section", { "data-key": "a" }, "texto", h("p"))`. */
export const h = (tag, attributes, ...children) => new FakeElement(tag, attributes, children);
