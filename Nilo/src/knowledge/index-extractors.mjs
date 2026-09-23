/**
 * Extractores del índice del proyecto (5.13.0).
 *
 * Deterministas, por expresiones y escaneo de líneas: sin dependencias, sin
 * parser del lenguaje y sin ejecutar nada del proyecto. Nada de lo que sale de
 * aquí es contenido: son nombres, números de línea y términos. El texto del
 * fichero es dato no confiable y nunca instrucción.
 */

const LANGUAGES = Object.freeze({
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".cs": "csharp", ".php": "php", ".rb": "ruby",
  ".md": "markdown", ".markdown": "markdown", ".mdx": "markdown",
});

const MANIFESTS = new Set(["package.json", "pyproject.toml", "go.mod", "Makefile", "makefile", "GNUmakefile", "composer.json"]);

function extensionOf(path) {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

export function baseName(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function languageOf(path) {
  if (MANIFESTS.has(baseName(path))) return "manifest";
  return LANGUAGES[extensionOf(path)] ?? null;
}

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "return", "const", "let", "var", "function",
  "class", "import", "export", "default", "async", "await", "new", "true", "false", "null", "undefined", "def", "self",
  "func", "type", "package", "public", "private", "static", "void", "string", "int", "else", "elif", "case", "break",
  "continue", "while", "throw", "try", "catch", "finally", "require", "module", "struct", "impl", "pub", "use",
  "los", "las", "del", "que", "por", "con", "una", "para", "como", "sin", "pero", "este", "esta", "sus", "hay"]);

/** Parte identificadores en palabras: `normalizarRuta` y `normalizar_ruta` dan normalizar y ruta. */
export function tokenize(text) {
  return String(text ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !STOP.has(word) && !/^\d+$/.test(word));
}

const MAX_TERMS = 48;

/** Los términos que más pesan en el fichero: señal de contenido sin copiar el contenido. */
function topTerms(text) {
  const counts = new Map();
  for (const word of tokenize(text.length > 200_000 ? text.slice(0, 200_000) : text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_TERMS).map(([word]) => word);
}

/** Todo lo que el índice guarda de un fichero. */
export function extractFile(path, text) {
  const language = languageOf(path);
  const lines = text.split(/\r?\n/);
  return { language, lines: lines.length, symbols: [], imports: [], headings: [], refs: [], terms: topTerms(text) };
}
