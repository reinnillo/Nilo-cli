/**
 * Extractores del índice del proyecto (5.13.0).
 *
 * Deterministas, por expresiones y escaneo de líneas: sin dependencias, sin
 * parser del lenguaje y sin ejecutar nada del proyecto. No buscan exactitud de
 * compilador sino lo que un agente necesita para abrir el tramo correcto:
 * definiciones de nivel superior con su rango de líneas, imports, encabezados
 * y los términos que más pesan en el fichero. Un fichero que no se entiende no
 * rompe el índice: queda indexado por ruta y términos, y marcado.
 *
 * Nada de lo que sale de aquí es contenido: son nombres, números de línea y
 * términos. El texto del fichero es dato no confiable y nunca instrucción.
 */

const LANGUAGES = Object.freeze({
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".cs": "csharp", ".php": "php", ".rb": "ruby",
  ".md": "markdown", ".markdown": "markdown", ".mdx": "markdown",
});

const MANIFESTS = new Set(["package.json", "pyproject.toml", "go.mod", "Makefile", "makefile", "GNUmakefile", "composer.json"]);

function extensionOf(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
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

/** ¿Es un fichero de pruebas? Por convención de nombre o por carpeta. */
export function isTestPath(path) {
  const name = baseName(path);
  return /(?:^|\/)(?:tests?|__tests__|spec)\//.test(path)
    || /\.(?:test|spec)\.[a-z]+$/i.test(name) || /^test_.+\.py$/.test(name) || /_test\.(?:py|go)$/.test(name)
    || /Tests?\.(?:java|cs)$/.test(name);
}

// --- términos ---------------------------------------------------------------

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

function topTerms(text) {
  const counts = new Map();
  for (const word of tokenize(text.length > 200_000 ? text.slice(0, 200_000) : text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_TERMS).map(([word]) => word);
}

// --- delimitadores ------------------------------------------------------------

/**
 * ¿Cuadran los delimitadores fuera de cadenas y comentarios? Es la única señal
 * de sintaxis rota que se puede dar sin un parser, y basta para marcar un
 * fichero a medio editar en vez de indexar rangos que no significan nada.
 */
/**
 * Fin de una cadena que empieza en `start`, o -1 si no cierra. Una comilla
 * simple o doble que no cierra en su línea no es una cadena (en Rust es un
 * lifetime, en prosa un apóstrofo): quien llama la trata como un carácter más.
 */
function stringEnd(text, start, quote, language) {
  const template = quote === "`" && (language === "javascript" || language === "typescript");
  const raw = quote === "`" && language === "go";
  let depth = 0;
  for (let end = start + 1; end < text.length; end += 1) {
    const char = text[end];
    if (char === "\\" && !raw) { end += 1; continue; }
    if (template && char === "$" && text[end + 1] === "{") { depth += 1; end += 1; continue; }
    if (template && depth && char === "}") { depth -= 1; continue; }
    if (!depth && char === quote) return end;
    if (quote !== "`" && char === "\n") return -1;
  }
  return -1;
}

/** ¿Una barra en esta posición abre una expresión regular en vez de dividir? */
function opensRegex(text, index) {
  const before = text.slice(Math.max(0, index - 16), index).trimEnd();
  return before === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before)
    || /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(before);
}

function regexEnd(text, start) {
  let inClass = false;
  for (let end = start + 1; end < text.length && text[end] !== "\n"; end += 1) {
    if (text[end] === "\\") { end += 1; continue; }
    if (text[end] === "[") inClass = true;
    else if (text[end] === "]") inClass = false;
    else if (text[end] === "/" && !inClass) return end;
  }
  return -1;
}

function balanced(text, language) {
  const pairs = { ")": "(", "]": "[", "}": "{" };
  const stack = [];
  const hashComments = language === "python";
  const slashComments = language !== "python";
  const script = language === "javascript" || language === "typescript";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (slashComments && char === "/" && text[index + 1] === "/") { index = text.indexOf("\n", index); if (index === -1) break; continue; }
    if (slashComments && char === "/" && text[index + 1] === "*") { index = text.indexOf("*/", index + 2); if (index === -1) return false; index += 1; continue; }
    if (hashComments && char === "#") { index = text.indexOf("\n", index); if (index === -1) break; continue; }
    if (language === "python" && (text.startsWith('"""', index) || text.startsWith("'''", index))) {
      index = text.indexOf(text.slice(index, index + 3), index + 3);
      if (index === -1) return false;
      index += 2; continue;
    }
    // En Rust una comilla simple es un lifetime salvo que cierre un carácter.
    if (char === "'" && language === "rust") {
      const literal = /^'(?:\\u\{[0-9a-fA-F]+\}|\\.|[^\\'\n])'/.exec(text.slice(index, index + 12));
      if (literal) index += literal[0].length - 1;
      continue;
    }
    if (char === '"' || char === "'" || (char === "`" && (script || language === "go"))) {
      const end = stringEnd(text, index, char, language);
      if (end !== -1) { index = end; continue; }
      if (char === "`") return false;
      continue;
    }
    if (script && char === "/" && opensRegex(text, index)) {
      const end = regexEnd(text, index);
      if (end !== -1) { index = end; continue; }
    }
    if (char === "(" || char === "[" || char === "{") stack.push(char);
    else if (pairs[char] && stack.pop() !== pairs[char]) return false;
  }
  return stack.length === 0;
}

// --- rangos ---------------------------------------------------------------------

/** El rango de una definición llega hasta la línea anterior a la siguiente, sin blancos finales. */
function withRanges(entries, lines) {
  const sorted = [...entries].sort((left, right) => left.line - right.line);
  return sorted.map((entry, index) => {
    let end = index + 1 < sorted.length ? sorted[index + 1].line - 1 : lines.length;
    while (end > entry.line && !lines[end - 1]?.trim()) end -= 1;
    return { ...entry, end };
  });
}

// --- por lenguaje ------------------------------------------------------------------

function javascript(lines) {
  const symbols = [];
  const imports = [];
  lines.forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trimEnd();
    let match = /^export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(text)
      ?? /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(text);
    if (match) { symbols.push({ name: match[1], kind: "function", line, exported: text.startsWith("export") }); }
    else if ((match = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text))) {
      symbols.push({ name: match[1], kind: "class", line, exported: text.startsWith("export") });
    } else if ((match = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text))) {
      symbols.push({ name: match[1], kind: "const", line, exported: true });
    } else if ((match = /^export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(text))) {
      symbols.push({ name: match[1], kind: "type", line, exported: true });
    } else if ((match = /^(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(text))) {
      symbols.push({ name: match[1], kind: "type", line, exported: false });
    }
    for (const found of text.matchAll(/(?:^|\s|;)(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']/g)) imports.push(found[1]);
    for (const found of text.matchAll(/^\s*import\s*["']([^"']+)["']/g)) imports.push(found[1]);
    for (const found of text.matchAll(/\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g)) imports.push(found[1]);
  });
  return { symbols, imports };
}

function python(lines) {
  const symbols = [];
  const imports = [];
  lines.forEach((text, index) => {
    const line = index + 1;
    let match = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(text);
    if (match) symbols.push({ name: match[1], kind: "function", line, exported: !match[1].startsWith("_") });
    else if ((match = /^class\s+([A-Za-z_]\w*)/.exec(text))) symbols.push({ name: match[1], kind: "class", line, exported: !match[1].startsWith("_") });
    if ((match = /^\s*from\s+([.\w]+)\s+import\s+(.+)$/.exec(text))) {
      imports.push(match[1]);
      // `from a import b` puede importar el módulo a.b: se ofrece como candidato.
      for (const name of match[2].replace(/[()]/g, "").split(",").map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean)) {
        if (/^[A-Za-z_]\w*$/.test(name)) imports.push(`${match[1]}${match[1].endsWith(".") ? "" : "."}${name}`);
      }
    } else if ((match = /^\s*import\s+(.+)$/.exec(text))) {
      for (const name of match[1].split(",").map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean)) imports.push(name);
    }
  });
  return { symbols, imports };
}

function go(lines) {
  const symbols = [];
  const imports = [];
  let inImports = false;
  lines.forEach((text, index) => {
    const line = index + 1;
    let match = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(text);
    if (match) symbols.push({ name: match[1], kind: "function", line, exported: /^[A-Z]/.test(match[1]) });
    else if ((match = /^type\s+([A-Za-z_]\w*)/.exec(text))) symbols.push({ name: match[1], kind: "type", line, exported: /^[A-Z]/.test(match[1]) });
    if (/^import\s*\($/.test(text.trim())) { inImports = true; return; }
    if (inImports) {
      if (text.trim() === ")") { inImports = false; return; }
      const spec = /"([^"]+)"/.exec(text);
      if (spec) imports.push(spec[1]);
      return;
    }
    if ((match = /^import\s+(?:\w+\s+)?"([^"]+)"/.exec(text.trim()))) imports.push(match[1]);
  });
  return { symbols, imports };
}

function rust(lines) {
  const symbols = [];
  const imports = [];
  lines.forEach((text, index) => {
    const match = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod|type|const|static|macro_rules!)\s*([A-Za-z_]\w*)/.exec(text);
    if (match) symbols.push({ name: match[2], kind: match[1] === "fn" ? "function" : match[1].replace("!", ""), line: index + 1, exported: text.startsWith("pub") });
    const impl = /^impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/.exec(text);
    if (impl) symbols.push({ name: impl[1], kind: "impl", line: index + 1, exported: false });
    const use = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(text);
    if (use) imports.push(use[1].trim());
  });
  return { symbols, imports };
}

function javaLike(lines, language) {
  const symbols = [];
  const imports = [];
  lines.forEach((text, index) => {
    const match = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|export)\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/.exec(text);
    if (match && /^(?:\s{0,4})\S/.test(text)) symbols.push({ name: match[2], kind: match[1], line: index + 1, exported: /\bpublic\b/.test(text) });
    const imported = language === "java" ? /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/.exec(text) : /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/.exec(text);
    if (imported) imports.push(imported[1]);
  });
  return { symbols, imports };
}

function php(lines) {
  const symbols = [];
  const imports = [];
  lines.forEach((text, index) => {
    const match = /^\s*(?:(?:abstract|final)\s+)?(function|class|interface|trait|enum)\s+&?([A-Za-z_]\w*)/.exec(text);
    if (match && !/^\s{5,}/.test(text)) symbols.push({ name: match[2], kind: match[1], line: index + 1, exported: true });
    const use = /^\s*use\s+([\w\\]+)/.exec(text);
    if (use) imports.push(use[1]);
    for (const found of text.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*["']([^"']+)["']/g)) imports.push(found[1]);
  });
  return { symbols, imports };
}

function ruby(lines) {
  const symbols = [];
  const imports = [];
  lines.forEach((text, index) => {
    const match = /^(?:\s{0,2})(def|class|module)\s+(?:self\.)?([A-Za-z_][\w:]*[?!]?)/.exec(text);
    if (match) symbols.push({ name: match[2], kind: match[1] === "def" ? "function" : match[1], line: index + 1, exported: true });
    const required = /^\s*require(?:_relative)?\s*\(?\s*["']([^"']+)["']/.exec(text);
    if (required) imports.push(text.includes("require_relative") ? `./${required[1]}` : required[1]);
  });
  return { symbols, imports };
}

/** Ancla como la genera GitHub: minúsculas, sin puntuación y con guiones. */
export function anchorOf(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function markdown(lines) {
  const headings = [];
  const refs = new Set();
  let fence = false;
  lines.forEach((text, index) => {
    if (/^\s*(```|~~~)/.test(text)) { fence = !fence; return; }
    if (!fence) {
      const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text);
      if (match) headings.push({ text: match[2], level: match[1].length, anchor: anchorOf(match[2]), line: index + 1 });
    }
    // Rutas que el documento cita: enlaces relativos y rutas entre backticks.
    for (const found of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) if (!/^[a-z]+:/i.test(found[1])) refs.add(found[1]);
    for (const found of text.matchAll(/`([\w./-]+\/[\w.-]+\.[A-Za-z0-9]+)(?::\d+)?`/g)) refs.add(found[1]);
  });
  // El rango de una sección llega hasta la siguiente del mismo nivel o superior.
  const ranged = headings.map((heading, index) => {
    const following = headings.slice(index + 1).find((entry) => entry.level <= heading.level);
    let end = following ? following.line - 1 : lines.length;
    while (end > heading.line && !lines[end - 1]?.trim()) end -= 1;
    return { ...heading, end };
  });
  return { headings: ranged, refs: [...refs] };
}

function manifest(path, text, lines) {
  const name = baseName(path);
  const symbols = [];
  if (name === "package.json" || name === "composer.json") {
    const parsed = JSON.parse(text);
    const scripts = parsed?.scripts && typeof parsed.scripts === "object" ? Object.keys(parsed.scripts) : [];
    for (const script of scripts) {
      const line = lines.findIndex((entry) => entry.includes(`"${script}"`)) + 1;
      symbols.push({ name: script, kind: "script", line: line || 1, exported: true });
    }
    return { symbols, imports: [], package: { name: parsed?.name ?? null, imports: parsed?.imports ?? null } };
  }
  if (name === "go.mod") {
    const module = lines.map((entry) => /^module\s+(\S+)/.exec(entry.trim())?.[1]).find(Boolean) ?? null;
    return { symbols, imports: [], package: { module } };
  }
  if (name === "pyproject.toml") {
    let inScripts = false;
    lines.forEach((entry, index) => {
      if (/^\s*\[/.test(entry)) { inScripts = /^\s*\[(?:project\.scripts|tool\.poetry\.scripts)\]\s*$/.test(entry); return; }
      const match = inScripts && /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(entry);
      if (match) symbols.push({ name: match[1], kind: "script", line: index + 1, exported: true });
    });
    return { symbols, imports: [] };
  }
  lines.forEach((entry, index) => {
    const match = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(entry);
    if (match && !match[1].startsWith(".")) symbols.push({ name: match[1], kind: "target", line: index + 1, exported: true });
  });
  return { symbols, imports: [] };
}

const EXTRACTORS = { javascript, typescript: javascript, python, go, rust, java: javaLike, csharp: javaLike, php, ruby };
const BALANCE_CHECKED = new Set(["javascript", "typescript", "python", "go", "rust", "java", "csharp"]);

/**
 * Todo lo que el índice guarda de un fichero. `error` marca lo que no se pudo
 * extraer con fiabilidad; el fichero sigue indexado por ruta y términos.
 */
export function extractFile(path, text) {
  const language = languageOf(path);
  const lines = text.split(/\r?\n/);
  const result = { language, lines: lines.length, symbols: [], imports: [], headings: [], refs: [], terms: topTerms(text) };
  try {
    if (language === "markdown") Object.assign(result, markdown(lines));
    else if (language === "manifest") {
      const extracted = manifest(path, text, lines);
      result.symbols = withRanges(extracted.symbols, lines);
      if (extracted.package) result.package = extracted.package;
    } else if (EXTRACTORS[language]) {
      const extracted = EXTRACTORS[language](lines, language);
      result.symbols = withRanges(extracted.symbols, lines);
      result.imports = [...new Set(extracted.imports)];
      if (BALANCE_CHECKED.has(language) && !balanced(text, language)) result.error = "unbalanced-delimiters";
    }
  } catch (error) {
    result.symbols = [];
    result.error = `extract-failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`;
  }
  return result;
}
