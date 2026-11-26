import { basename } from "node:path";
import { projectTree } from "#core/project-boundary";

/**
 * Los ecosistemas del proyecto, por un solo sitio: el directorio más alto con
 * el manifiesto de cada uno (uno de un espacio de trabajo cubre a los de
 * dentro). Lo leen la inspección (sus comprobaciones genéricas), la ficha del
 * proyecto en el hub (su stack) y el contrato de arquitectura (qué es una app
 * del ecosistema, 22.8.0). Vive en `core` porque no decide nada del flujo: sólo
 * lee el árbol.
 */
const MANIFESTS = Object.freeze({ npm: "package.json", go: "go.mod", cargo: "Cargo.toml", python: "pyproject.toml" });

/** Cada ecosistema detectado con su directorio y los archivos que caen dentro. */
export function ecosystemDirectories(root) {
  const files = projectTree(root).files;
  const found = [];
  for (const [ecosystem, manifest] of Object.entries(MANIFESTS)) {
    const directories = files.filter((path) => basename(path) === manifest).map((path) => path.slice(0, -manifest.length).replace(/\/$/, "") || ".")
      .sort((left, right) => left.length - right.length);
    const top = [];
    for (const directory of directories) if (!top.some((parent) => parent === "." || directory.startsWith(`${parent}/`))) top.push(directory);
    for (const directory of top) found.push({ ecosystem, directory, files: files.filter((path) => directory === "." || path.startsWith(`${directory}/`)) });
  }
  return found;
}

/** El stack del proyecto: cada ecosistema detectado y su directorio. */
export const projectStack = (root) => ecosystemDirectories(root).map(({ ecosystem, directory }) => ({ ecosystem, directory }));
