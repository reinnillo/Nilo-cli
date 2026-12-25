import { written } from "../src/core/text-format.mjs";

/** Los textos de la ventana, en el idioma del equipo (EN1, 1.8.0): el proceso principal sabe cuál es y trae sus traducciones. */
export { either, p } from "../src/core/text-format.mjs";

const { value = { language: "es", entries: [] } } = await window.nilo.texts();
const translations = value.language === "es" ? null : new Map(value.entries);
export const t = (...args) => written(args, translations);

/** Lo que `index.html` trae escrito: sus textos y los nombres que lee un lector de pantalla. */
if (translations) {
  document.documentElement.lang = value.language;
  document.title = t(document.title);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent.trim();
    if (text) walker.currentNode.textContent = walker.currentNode.textContent.replace(text, () => t(text));
  }
  for (const element of document.querySelectorAll("[aria-label]")) element.setAttribute("aria-label", t(element.getAttribute("aria-label")));
}
