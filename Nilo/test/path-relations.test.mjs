import test from "node:test";
import assert from "node:assert/strict";
import { pathMatchesPattern, patternContains, patternsIntersect, reviewCodeUnit, scopeFitsWorkSet } from "#execution/code-unit";

/**
 * Relaciones entre patrones de ruta (R1, 20.1.0). Contención y cruce se
 * deciden con la semántica de `pathMatchesPattern`, segmento a segmento; antes
 * se aproximaban por prefijo literal o con una ruta sonda y un patrón no cabía
 * en sí mismo. Cada fila se contrasta además con rutas de muestra: una relación
 * que diga «contiene» o «no se cruzan» no puede desmentirla una ruta concreta.
 */

const SAMPLES = ["src", "src/a.css", "src/x/y.css", "src/x/logo/y.css", "src/x/logo/z.svg", "src/x/a/b/y.css",
  "src/x/logo", "src/index.mjs", "src/lib/util.mjs", "src/lib/deep/util.mjs", "test/a.test.mjs", "docs/a.md",
  "a.md", "src/x/ab/y.css", "src/x/abc/y.css", "src/migrations/001.sql", "lib/src/a.css"];

const CONTAINS = [
  // [envoltura, patrón, ¿contiene?]
  ["src/x/*/y.css", "src/x/*/y.css", true],
  ["src/x/*/y.css", "src/x/logo/y.css", true],
  ["src/x/*/y.css", "src/x/logo/z.svg", false],
  ["src/x/*/y.css", "src/x/**/y.css", false],
  ["src/x/**/y.css", "src/x/*/y.css", true],
  ["src/**", "src/x/*/y.css", true],
  ["src", "src/x/*/y.css", true],
  ["src", "src", true],
  ["src/a.css", "src/a.css", true],
  ["src/a.css", "src/b.css", false],
  ["src/**", "test/**", false],
  ["**/*.mjs", "src/**/*.mjs", true],
  ["src/**/*.mjs", "**/*.mjs", false],
  ["**", "src/**", true],
  ["**", "**", true],
  ["src/**", "**", false],
  ["src/x/?b/y.css", "src/x/ab/y.css", true],
  ["src/x/?b/y.css", "src/x/?b/y.css", true],
  ["src/x/ab/y.css", "src/x/?b/y.css", false],
  ["src/x/a*/y.css", "src/x/ab*/y.css", true],
  ["src/x/ab*/y.css", "src/x/a*/y.css", false],
  ["src/*.css", "src/a.css", true],
  ["src/*.css", "src/x/y.css", false],
  ["src/lib/**", "src/lib", true],
  ["src/lib", "src/lib/**", true],
];

const INTERSECTS = [
  ["src/x/*/y.css", "src/x/logo/z.svg", false],
  ["src/x/*/y.css", "src/x/logo/y.css", true],
  ["src/x/*/y.css", "src/x/logo", true],
  ["src/x/*/y.css", "src/x/**", true],
  ["src/x/*/y.css", "src/x/*/z.svg", false],
  ["**/*.css", "src/**/*.svg", false],
  ["**/*.css", "src/**", true],
  ["src/**", "test/**", false],
  ["src", "src2", false],
  ["src", "src/a.css", true],
  ["**", "docs/a.md", true],
  ["src/x/a?/y.css", "src/x/*c/y.css", true],
  ["src/x/a?/y.css", "src/x/abc/y.css", false],
  ["src/*.mjs", "src/lib/*.mjs", false],
  ["src/**/util.mjs", "src/lib/*", true],
];

for (const [envelope, pattern, expected] of CONTAINS) {
  test(`${envelope} ${expected ? "contiene" : "no contiene"} ${pattern}`, () => {
    assert.equal(patternContains(envelope, pattern), expected);
    if (expected) {
      for (const path of SAMPLES.filter((sample) => pathMatchesPattern(sample, pattern))) {
        assert.ok(pathMatchesPattern(path, envelope), `${path} casa ${pattern} y no ${envelope}`);
      }
    }
  });
}

for (const [left, right, expected] of INTERSECTS) {
  test(`${left} ${expected ? "se cruza" : "no se cruza"} con ${right}`, () => {
    assert.equal(patternsIntersect(left, right), expected);
    assert.equal(patternsIntersect(right, left), expected, "el cruce es simétrico");
    if (!expected) {
      const both = SAMPLES.filter((sample) => pathMatchesPattern(sample, left) && pathMatchesPattern(sample, right));
      assert.deepEqual(both, [], "una ruta de muestra casa los dos");
    }
  });
}

test("un `**` pegado a otro texto cruza barras: el cruce lo da por posible y la contención no lo da por cierto", () => {
  assert.equal(pathMatchesPattern("src/a/b.css", "src/**.css"), true);
  assert.equal(patternsIntersect("src/**.css", "src/a/b.css"), true);
  assert.equal(patternContains("src/**.css", "src/a/b.css"), false, "como envoltura nombra menos de lo que casa");
  assert.equal(patternContains("src/*.css", "src/**.css"), false, "como contenido nombra más");
  assert.equal(patternContains("src/**", "src/**.css"), true);
});

test("la alineación de alcance usa la contención: un patrón de un nivel cabe en sí mismo y en su subárbol, no en un hermano", () => {
  assert.equal(scopeFitsWorkSet(["src/x/*/y.css"], ["src/x/*/y.css"]), true);
  assert.equal(scopeFitsWorkSet(["src/x/**"], ["src/x/*/y.css", "src/x/logo/z.svg"]), true);
  assert.equal(scopeFitsWorkSet(["src/x/*/y.css"], ["src/x/*/y.css", "src/x/logo/z.svg"]), false);
});

test("un forbidden que contiene al write lo anula; uno que lo recorta no", () => {
  const unit = (write, forbidden) => reviewCodeUnit({ schema_version: "1.0.0", work_item_id: "U-1", objective: "Recortar el alcance",
    scope: { read_paths: ["src/**"], write_paths: [write], forbidden_paths: [forbidden], max_files_changed: 3 },
    implementation_guidance: { required: [], forbidden: [], references: [] }, acceptance: [{ id: "A1", description: "ok" }],
    validation: [{ id: "V1", command: "node --version" }] });
  const cancels = (write, forbidden) => unit(write, forbidden).errors.some((error) => /anula por completo/.test(error));
  assert.equal(cancels("src/x/*/y.css", "src/x/**"), true);
  assert.equal(cancels("src/x/*/y.css", "src/x/*/y.css"), true);
  assert.equal(cancels("src/**/*.css", "src/**"), true, "el prefijo estático no lo veía: el write empieza con un comodín tras src");
  assert.equal(cancels("src/**", "src/migrations/**"), false);
  assert.equal(cancels("src/x/*/y.css", "src/x/logo/**"), false);
  // El recorte parcial se dice (R2): qué write y qué forbidden; uno disjunto o uno que anula no es recorte.
  assert.deepEqual(unit("src/x/*/y.css", "src/x/logo/**").scope_notes,
    ["scope.forbidden_paths src/x/logo/** recorta scope.write_paths src/x/*/y.css: lo que caiga en src/x/logo/** no se podrá escribir"]);
  assert.deepEqual(unit("src/**", "test/**").scope_notes, []);
  assert.deepEqual(unit("src/x/*/y.css", "src/x/**").scope_notes, []);
});
