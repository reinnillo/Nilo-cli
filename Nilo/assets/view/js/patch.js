// Repintado por sección (R2, 22.3.0): cada nodo se compara por su clave y su huella, y sólo se reemplaza el que cambió.
//
// La clave de un hijo es su `data-key` o, sin ella, su etiqueta y su posición entre los hermanos sin clave de la
// misma etiqueta. La huella es el HTML con que se pintó. Un hijo con la misma clave y la misma huella se conserva
// tal cual: su foco, su scroll, lo escrito en él y lo abierto o cerrado siguen ahí. Uno que cambió se reemplaza
// entero, salvo que el anterior y el nuevo lleven `data-keyed`: entonces se conserva el nodo y se comparan sus hijos.

/** La huella de cada nodo pintado dentro de un contenedor con `data-keyed`. */
const PRINTS = new WeakMap();

function keyedChildren(parent) {
  const counts = new Map();
  return [...parent.children].map((child) => {
    const key = child.getAttribute("data-key");
    if (key !== null) return [`key:${key}`, child];
    const index = counts.get(child.tagName) ?? 0;
    counts.set(child.tagName, index + 1);
    return [`${child.tagName}:${index}`, child];
  });
}

/** Guarda la huella de un nodo nuevo y la de cada descendiente que vive en un contenedor con `data-keyed`. */
function stamp(node, html = node.outerHTML) {
  PRINTS.set(node, html);
  if (!node.hasAttribute("data-keyed")) return;
  for (const child of node.children) stamp(child);
}

/** El nodo conservado toma los atributos del nuevo. */
function syncAttributes(current, next) {
  for (const { name } of [...current.attributes]) if (!next.hasAttribute(name)) current.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (current.getAttribute(name) !== value) current.setAttribute(name, value);
}

/**
 * Deja los hijos de `current` como los de `next`, conservando los que no
 * cambiaron. Devuelve los nodos que entraron, para pintar su geometría y lo que
 * haga falta sólo sobre ellos.
 */
function reconcile(current, next, fresh = []) {
  const before = new Map(keyedChildren(current));
  const wanted = keyedChildren(next).map(([key, node]) => {
    const html = node.outerHTML;
    const old = before.get(key);
    if (old && old.tagName === node.tagName) {
      if (PRINTS.get(old) === html) return old;
      if (old.hasAttribute("data-keyed") && node.hasAttribute("data-keyed")) {
        syncAttributes(old, node);
        reconcile(old, node, fresh);
        PRINTS.set(old, html);
        return old;
      }
    }
    stamp(node, html);
    fresh.push(node);
    return node;
  });
  wanted.forEach((node, index) => {
    const at = current.children[index] ?? null;
    if (at !== node) current.insertBefore(node, at);
  });
  while (current.children.length > wanted.length) current.lastElementChild.remove();
  return fresh;
}

/** Repinta los hijos de `container` con `html`; devuelve los nodos que entraron, ya con su geometría. */
function patchChildren(container, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const fresh = reconcile(container, template.content);
  for (const node of fresh) applyGeometry(node);
  return fresh;
}

/** De lo que entró al repintar, lo que vive en alguna de las secciones `changed` (su `data-section`): lo que destella. */
const changedNodes = (fresh, changed) => fresh.filter((node) => changed.some((section) => node.closest(`[data-section~="${section}"]`)));
