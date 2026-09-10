import test from "node:test";
import assert from "node:assert/strict";
import { pathMatchesPattern, reviewCodeUnit, verifyDiffScope } from "../src/code-unit.mjs";

/**
 * Corpus de formas reales de `write_paths`.
 *
 * El riesgo que cubre esta suite no es el falso negativo —una ruta ajena que se
 * cuela— sino el FALSO POSITIVO: una forma perfectamente normal que el matcher
 * rechaza en silencio. Cuando eso pasa, el harness marca `pending_scope_failure`
 * sobre un cambio legítimo, no ejecuta el `test_command`, quema la ronda y a la
 * tercera escala con una hipótesis falsa. Ya ocurrió una vez
 * (`pathMatchesPattern("src/index.mjs", "src/**\/*.mjs")` daba `false`) y lo
 * encontró una auditoría, no las pruebas.
 *
 * Por eso la tabla es declarativa y cada entrada declara su `origen`: las formas
 * salen de ecosistemas reales (Node, monorepos, Next.js, GitHub Actions), no de
 * las que eligió quien escribió el matcher, que comparten su punto ciego.
 *
 * Cada entrada declara `dentro` y `fuera`. Sin `fuera` el caso no prueba nada:
 * un matcher que aceptara todo pasaría la tabla entera.
 */
const CORPUS = [
  // 1. Node / ESM plano.
  {
    patron: "src/**",
    origen: "Node ESM: el árbol de fuente entero, la forma más común de write-set",
    dentro: ["src/index.mjs", "src/a/b.mjs", "src/a/b/c/d.mjs"],
    fuera: ["src", "srcx/a.mjs", "docs/a.mjs", "index.mjs"],
  },
  {
    patron: "src/**/*.mjs",
    origen: "Node ESM: el árbol de fuente restringido por extensión; forma que produce cualquier glob estándar",
    dentro: ["src/index.mjs", "src/a/b.mjs", "src/a/b/c.mjs"],
    fuera: ["src/index.ts", "docs/x.mjs", "srcx/a.mjs", "src/a.mjs.txt"],
  },
  {
    patron: "src/*.mjs",
    origen: "Node ESM: sólo la raíz del paquete, sin subdirectorios",
    dentro: ["src/index.mjs", "src/paths.mjs"],
    fuera: ["src/a/b.mjs", "src/index.ts", "index.mjs"],
  },
  {
    patron: "src/**/index.mjs",
    origen: "Node ESM: los barriles de cada directorio, incluida la raíz",
    dentro: ["src/index.mjs", "src/a/index.mjs", "src/a/b/index.mjs"],
    fuera: ["src/otro.mjs", "index.mjs", "src/index.ts"],
  },

  // 2. Monorepo.
  {
    patron: "packages/*/src/**",
    origen: "Monorepo npm workspaces: la fuente de cada paquete, un solo nivel de paquete",
    dentro: ["packages/core/src/a.ts", "packages/core/src/deep/a.ts", "packages/ui/src/index.ts"],
    fuera: ["packages/core/lib/a.ts", "packages/a/b/src/x.ts", "packages/core/src", "src/a.ts"],
  },
  {
    patron: "packages/@scope/pkg/src/**",
    origen: "Monorepo con paquetes con scope: la arroba es un carácter corriente de la ruta",
    dentro: ["packages/@scope/pkg/src/index.ts", "packages/@scope/pkg/src/a/b.ts"],
    fuera: ["packages/@scope/otro/src/index.ts", "packages/scope/pkg/src/index.ts", "packages/@scope/pkg/src"],
  },
  {
    patron: "apps/web/**",
    origen: "Monorepo Turborepo/Nx: una aplicación completa",
    dentro: ["apps/web/app/page.tsx", "apps/web/package.json"],
    fuera: ["apps/admin/app/page.tsx", "apps/web", "apps/website/page.tsx"],
  },

  // 3. Fichero único y prefijo de directorio.
  {
    patron: "src/auth/session.ts",
    origen: "Unit quirúrgica: un único fichero declarado por su ruta exacta",
    dentro: ["src/auth/session.ts"],
    fuera: ["src/auth/session.tsx", "src/auth/session.ts.bak", "src/auth/otro.ts", "src/auth/sessionXts"],
  },
  {
    patron: "src/api",
    origen: "Prefijo de directorio sin comodín: un write-set escrito a mano cubre el contenido del directorio",
    dentro: ["src/api", "src/api/index.ts", "src/api/routes/user.ts"],
    fuera: ["src/apix/index.ts", "src/api.ts", "api/index.ts"],
  },

  // 5. Next.js App Router: paréntesis y corchetes son literales de la ruta.
  {
    patron: "app/(dashboard)/**",
    origen: "Next.js App Router: grupo de rutas; los paréntesis son literales del nombre de directorio",
    dentro: ["app/(dashboard)/page.tsx", "app/(dashboard)/settings/page.tsx"],
    fuera: ["app/dashboard/page.tsx", "app/other/page.tsx", "app/(dashboard)"],
  },
  {
    patron: "app/[id]/page.tsx",
    origen: "Next.js App Router: segmento dinámico; los corchetes son literales, no una clase de caracteres",
    dentro: ["app/[id]/page.tsx"],
    fuera: ["app/xid/page.tsx", "app/i/page.tsx", "app/[id]/layout.tsx", "app/[iid]/page.tsx"],
  },
  {
    patron: "app/[...slug]/**",
    origen: "Next.js App Router: catch-all; los puntos son literales, no comodines de regex",
    dentro: ["app/[...slug]/page.tsx", "app/[...slug]/a/b.tsx"],
    fuera: ["app/slug/page.tsx", "app/[..slug]/page.tsx", "app/[...slug]"],
  },

  // 6. Dotfiles y CI.
  {
    patron: ".github/workflows/*.yml",
    origen: "GitHub Actions: los workflows de la raíz del directorio, no los de subdirectorios",
    dentro: [".github/workflows/ci.yml", ".github/workflows/release.yml"],
    fuera: [".github/workflows/ci.yaml", ".github/workflows/nested/ci.yml", ".github/dependabot.yml"],
  },
  {
    patron: ".harness/docs/**",
    origen: "Este mismo repositorio: la documentación gobernada vive bajo un directorio oculto",
    dentro: [".harness/docs/STATUS.md", ".harness/docs/adr/001.md"],
    fuera: [".harness/config.json", ".harness/docs", "harness/docs/STATUS.md"],
  },

  // 7. Co-locación de tests.
  {
    patron: "src/**/*.test.ts",
    origen: "Jest/Vitest: tests junto al código que prueban",
    dentro: ["src/a.test.ts", "src/a/b.test.ts"],
    fuera: ["src/a.ts", "src/a.test.tsx", "test/a.test.ts", "src/test.ts"],
  },
  {
    patron: "**/*.md",
    origen: "Unit de documentación: una extensión en todo el repositorio, que sí es un alcance",
    dentro: ["README.md", "docs/a/b.md", ".harness/docs/STATUS.md"],
    fuera: ["README.txt", "docs/a/b.mdx", "docs"],
  },

  // 9. Caracteres corrientes en rutas.
  {
    patron: "src/my-mod_v2.0/**",
    origen: "Nombres reales de módulo: guion, guion bajo, dígitos y punto en el nombre de directorio",
    dentro: ["src/my-mod_v2.0/index.ts", "src/my-mod_v2.0/a/b.ts"],
    fuera: ["src/my-mod_v2X0/index.ts", "src/my-mod_v2.0", "src/my-mod_v2.1/index.ts"],
  },
  {
    patron: "docs/my notes/**",
    origen: "Directorio con espacio: corriente en repositorios de producto, y el matcher no tokeniza",
    dentro: ["docs/my notes/a.md", "docs/my notes/sub/b.md"],
    fuera: ["docs/mynotes/a.md", "docs/my notes", "docs/my  notes/a.md"],
  },

  // 10. Formas que el corpus encontró rotas y esta unit corrigió.
  {
    patron: "src/**/",
    origen: "Barra final para decir «el directorio»: forma que escribe cualquiera y que antes no nombraba NADA",
    dentro: ["src/index.mjs", "src/a/b.mjs"],
    fuera: ["src", "otro/a.mjs", "srcx/a.mjs"],
  },
  {
    patron: "src/*/",
    origen: "Barra final sobre un solo segmento: se decide como `src/*`, la lectura que deniega más",
    dentro: ["src/index.mjs", "src/a.txt"],
    fuera: ["src/deep/a.mjs", "src", "index.mjs"],
  },
  {
    patron: "a/**/**/b",
    origen: "`**` repetido: sale de concatenar prefijos al generar un write-set; antes exigía dos directorios",
    dentro: ["a/b", "a/x/b", "a/x/y/b"],
    fuera: ["a/bb", "ab", "x/a/b", "a/b/c"],
  },
  {
    patron: "**/**/x.mjs",
    origen: "`**` repetido al principio: misma generación automática, mismo fallo",
    dentro: ["x.mjs", "a/x.mjs", "a/b/x.mjs"],
    fuera: ["otro.mjs", "a/otro.mjs", "x.mjsx"],
  },
];

/**
 * Formas que esta unit decide NO soportar. La regla es que no pueden fallar en
 * silencio: un `write_paths` que no casa con nada parece válido y bloquea todo
 * cambio, que es la peor salida posible. `reviewCodeUnit` las rechaza nombrando
 * la alternativa exacta.
 */
const NO_SOPORTADO = [
  {
    patron: "src/**/*.{ts,tsx}",
    origen: "Expansión de llaves de bash/globby, muy común en configuración de linters",
    alternativa: "src/**/*.ts y src/**/*.tsx",
  },
  {
    patron: "src/{api,web}/**",
    origen: "Expansión de llaves sobre directorios",
    alternativa: "src/api/** y src/web/**",
  },
];

/**
 * Formas que abarcan el repositorio entero escritas de otra manera. La guarda
 * `WHOLE_REPOSITORY` comparaba cadenas literales, así que bastaba con escribir
 * el mismo alcance de otro modo para esquivarla: `*\/**` autoriza escribir
 * dentro de cualquier directorio del repositorio y pasaba la revisión.
 */
const REPOSITORIO_ENTERO = ["**", "*", ".", "./**", "**/*", "*/**", "*/**/*", "**/**", "./**/*", "**/**/*", "**/"];

const unitBase = () => ({
  id: "CODE-UNIT-CORPUS",
  title: "Unit sintetica del corpus de alcance",
  objective: { outcome: "Comprobar la forma declarada de write_paths", non_goals: [] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 20 },
  contract: { inputs: [], outputs: ["El alcance decide igual en revision y en verificacion"],
    invariants: ["El matcher nunca acepta de mas"], edge_cases: [] },
  implementation_guidance: { required: [], forbidden: [], references: [] },
  acceptance: { checks: ["El corpus termina en verde"], test_command: "node --test test/code-unit-corpus.test.mjs" },
});

/** La `scope` completa que verá `verifyDiffScope`, validada antes por la revisión. */
function scopeDe(patron) {
  const unit = unitBase();
  unit.scope.write_paths = [patron];
  unit.scope.read_paths = [patron];
  const review = reviewCodeUnit(unit);
  assert.equal(review.ok, true, `la revision rechaza una forma legitima ${patron}: ${review.errors.join("; ")}`);
  return review.unit.scope;
}

const conBarrasWindows = (value) => value.replaceAll("/", "\\");

test("el corpus es un instrumento valido: cada forma declara origen, dentro y fuera", () => {
  assert.ok(CORPUS.length >= 20, `el corpus necesita cubrir las familias reales, tiene ${CORPUS.length}`);
  const patrones = new Set();
  for (const caso of CORPUS) {
    assert.equal(typeof caso.origen, "string");
    assert.ok(caso.origen.trim().length >= 20, `${caso.patron} no dice de donde sale su forma`);
    assert.ok(caso.dentro.length >= 1, `${caso.patron} no declara ninguna ruta que deba casar`);
    // Un caso sin `fuera` no prueba nada: un matcher que aceptara todo pasaria.
    assert.ok(caso.fuera.length >= 1, `${caso.patron} no declara ninguna ruta que NO deba casar`);
    const solapan = caso.dentro.filter((path) => caso.fuera.includes(path));
    assert.deepEqual(solapan, [], `${caso.patron} declara la misma ruta dentro y fuera`);
    assert.equal(patrones.has(caso.patron), false, `el corpus repite el patron ${caso.patron}`);
    patrones.add(caso.patron);
  }
});

test("pathMatchesPattern decide cada forma real del corpus", () => {
  const fallos = [];
  for (const { patron, origen, dentro, fuera } of CORPUS) {
    for (const path of dentro) {
      if (pathMatchesPattern(path, patron) !== true) {
        fallos.push(`FALSO POSITIVO: ${path} deberia caer dentro de ${patron} (${origen})`);
      }
    }
    for (const path of fuera) {
      if (pathMatchesPattern(path, patron) !== false) {
        fallos.push(`ACEPTA DE MAS: ${path} no deberia caer dentro de ${patron} (${origen})`);
      }
    }
  }
  assert.deepEqual(fallos, [], fallos.join("\n"));
});

test("verifyDiffScope decide igual que el matcher, que es donde el fallo se vuelve violacion", () => {
  for (const { patron, dentro, fuera } of CORPUS) {
    const scope = scopeDe(patron);

    const legitimo = verifyDiffScope(dentro, scope);
    assert.equal(legitimo.ok, true,
      `un diff legitimo dentro de ${patron} se reporta como violacion: ${JSON.stringify(legitimo.violations)}`);
    assert.equal(legitimo.changed_count, dentro.length);

    for (const path of fuera) {
      const salida = verifyDiffScope([path], scope);
      assert.equal(salida.ok, false, `${path} deberia quedar fuera de ${patron}`);
      assert.deepEqual(salida.violations.map((entry) => entry.kind), ["outside-write-paths"]);
      assert.equal(salida.violations[0].observed, path);
      assert.equal(salida.violations[0].expected, `sólo rutas dentro de write_paths: ${patron}`);
    }
  }
});

test("la barra invertida de Windows no cambia ninguna decision del corpus", () => {
  const fallos = [];
  for (const { patron, dentro, fuera } of CORPUS) {
    const patronWindows = conBarrasWindows(patron);
    for (const [path, esperado] of [...dentro.map((p) => [p, true]), ...fuera.map((p) => [p, false])]) {
      const observado = conBarrasWindows(path);
      const variantes = [
        [`ruta con \\`, observado, patron],
        [`patron con \\`, path, patronWindows],
        [`ambos con \\`, observado, patronWindows],
      ];
      for (const [etiqueta, p, g] of variantes) {
        if (pathMatchesPattern(p, g) !== esperado) fallos.push(`${etiqueta}: ${p} vs ${g} deberia ser ${esperado}`);
      }
    }
  }
  assert.deepEqual(fallos, [], fallos.join("\n"));

  // Y el diff observado en Windows llega con `\`: la normalizacion es de la
  // verificacion, no del llamante.
  const scope = scopeDe("src/**/*.mjs");
  assert.equal(verifyDiffScope(["src\\a\\b.mjs"], scope).ok, true);
  assert.equal(verifyDiffScope([{ status: "M", path: "src\\a\\b.mjs" }], scope).ok, true);
  assert.equal(verifyDiffScope(["docs\\a.mjs"], scope).ok, false);
});

test("un forbidden_path recorta un write_path amplio y el recorte gana ruta a ruta", () => {
  const unit = unitBase();
  unit.scope.write_paths = ["src/**"];
  unit.scope.forbidden_paths = ["src/migrations/**"];
  const review = reviewCodeUnit(unit);
  assert.equal(review.ok, true, review.errors.join("; "));

  const scope = review.unit.scope;
  assert.equal(verifyDiffScope(["src/servicio.mjs", "src/a/b.mjs"], scope).ok, true);

  const recortado = verifyDiffScope(["src/servicio.mjs", "src/migrations/001.sql"], scope);
  assert.equal(recortado.ok, false);
  assert.deepEqual(recortado.violations.map((entry) => entry.kind), ["forbidden-path"]);
  assert.equal(recortado.violations[0].path, "src/migrations/001.sql");

  // El recorte tambien vale con las formas que esta unit arreglo: el forbidden
  // sigue ganando cuando el write llega con barra final o con `**` repetido.
  for (const write of ["src/**/", "src/**/**"]) {
    const variante = unitBase();
    variante.scope.write_paths = [write];
    variante.scope.forbidden_paths = ["src/migrations/**"];
    const revisada = reviewCodeUnit(variante);
    assert.equal(revisada.ok, true, `${write}: ${revisada.errors.join("; ")}`);
    assert.equal(verifyDiffScope(["src/servicio.mjs"], revisada.unit.scope).ok, true, write);
    const prohibido = verifyDiffScope(["src/migrations/001.sql"], revisada.unit.scope);
    assert.deepEqual(prohibido.violations.map((entry) => entry.kind), ["forbidden-path"], write);
  }
});

test("la expansion de llaves se rechaza en la revision, nunca en silencio", () => {
  for (const { patron, origen, alternativa } of NO_SOPORTADO) {
    // El matcher trata las llaves como literales: deniega, que es el lado
    // seguro, pero denegar en silencio bloquea todo cambio legitimo.
    assert.equal(pathMatchesPattern("src/a.ts", patron), false, origen);
    assert.equal(pathMatchesPattern("src/api/a.ts", patron), false, origen);

    for (const lista of ["read_paths", "write_paths", "forbidden_paths"]) {
      const unit = unitBase();
      unit.scope[lista] = [patron];
      const review = reviewCodeUnit(unit);
      assert.equal(review.ok, false, `${lista} acepta ${patron} y luego no nombra nada`);
      const texto = review.errors.join("; ");
      assert.match(texto, new RegExp(`scope\\.${lista}\\[0\\] usa expansión de llaves`));
      assert.match(texto, /sintaxis no soportada por el alcance/);
      // El error tiene que decir la alternativa, o el autor la vuelve a escribir igual.
      assert.ok(texto.includes(alternativa), `el error no nombra la alternativa ${alternativa}: ${texto}`);
    }
  }

  // Las dos entradas separadas que el error propone si son validas y cubren lo
  // que el autor queria decir.
  const unit = unitBase();
  unit.scope.write_paths = ["src/**/*.ts", "src/**/*.tsx"];
  const review = reviewCodeUnit(unit);
  assert.equal(review.ok, true, review.errors.join("; "));
  assert.equal(verifyDiffScope(["src/a.ts", "src/a/b.tsx"], review.unit.scope).ok, true);
});

test("un write_paths que abarca el repositorio entero se rechaza se escriba como se escriba", () => {
  for (const patron of REPOSITORIO_ENTERO) {
    const unit = unitBase();
    unit.scope.write_paths = [patron];
    const review = reviewCodeUnit(unit);
    assert.equal(review.ok, false, `${patron} pasa la guarda de repositorio entero`);
    assert.match(review.errors.join("; "), /abarca todo el repositorio/);
  }

  // La guarda no puede llevarse por delante un alcance real y acotado.
  for (const patron of ["src/**", "packages/*/src/**", "**/*.md", "app/(dashboard)/**", "src/**/"]) {
    const unit = unitBase();
    unit.scope.write_paths = [patron];
    assert.equal(reviewCodeUnit(unit).ok, true, `${patron} es un alcance legitimo y se rechazo`);
  }
});

test("la distincion entre * y ** sigue en pie: ninguna correccion acepta de mas", () => {
  // Es la base de forbiddenCancelsWrite; si `src/*` empezara a nombrar
  // `src/deep/a.mjs`, un forbidden dejaria de recortar lo que el autor cree.
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*"), false);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/*"), true);
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*/*"), true);
  assert.equal(pathMatchesPattern("src/deep/mas/a.mjs", "src/*/*"), false);
  assert.equal(pathMatchesPattern("packages/a/b/src/x.ts", "packages/*/src/**"), false);

  // La normalizacion de barra final y de `**` repetido no toca esa frontera.
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*/"), false);
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*/*/"), true, "`src/*/*/` decide como `src/*/*`");
  assert.equal(pathMatchesPattern("src/deep/mas/a.mjs", "src/*/*/"), false);
  assert.equal(pathMatchesPattern("a/b/c", "a/**/**/b"), false);
  assert.equal(pathMatchesPattern("x/a/b", "a/**/**/b"), false);

  // Entradas degeneradas: se deniega, no se lanza.
  for (const patron of ["", "/", "//"]) assert.equal(pathMatchesPattern("src/a.mjs", patron), false, patron);
  for (const path of ["", null, undefined]) assert.equal(pathMatchesPattern(path, "src/**"), false, String(path));
});

test("ningun patron del corpus hace explotar el motor de expresiones regulares", () => {
  const exoticos = [...CORPUS.map((caso) => caso.patron), ...NO_SOPORTADO.map((caso) => caso.patron),
    "app/(a|b)/**", "src/[a-z]/**", "src/a+b/**", "src/$var/**", "src/^raiz/**", "docs/100%/**", "src/a.b.c/**"];
  for (const patron of exoticos) {
    assert.doesNotThrow(() => pathMatchesPattern("cualquier/ruta/x.mjs", patron), `patron ${patron}`);
    // Los metacaracteres son literales de la ruta, no sintaxis: `(a|b)` nombra
    // un directorio llamado `(a|b)`, no una alternativa.
    assert.equal(pathMatchesPattern("app/a/page.tsx", "app/(a|b)/**"), false);
    assert.equal(pathMatchesPattern("app/(a|b)/page.tsx", "app/(a|b)/**"), true);
    assert.equal(pathMatchesPattern("src/x/a.ts", "src/[a-z]/**"), false);
    assert.equal(pathMatchesPattern("src/[a-z]/a.ts", "src/[a-z]/**"), true);
  }
});

test("las formas reales de un diff se verifican igual que una ruta suelta", () => {
  const unit = unitBase();
  unit.scope.write_paths = ["src/**", "docs/my notes/**"];
  unit.scope.read_paths = ["src/**"];
  unit.scope.max_files_changed = 5;
  const scope = reviewCodeUnit(unit).unit.scope;

  // `changedPaths` entrega `{status, path}`; con `--find-renames` el path es el
  // destino del renombrado, y un borrado llega igual que una modificacion.
  const renombrado = { status: "R100", path: "src/nuevo.mjs" };
  const borrado = { status: "D", path: "src/viejo.mjs" };
  const conEspacios = { status: "M", path: "docs/my notes/guia de estilo.md" };
  const movido = verifyDiffScope([renombrado, borrado, conEspacios], scope);
  assert.equal(movido.ok, true, JSON.stringify(movido.violations));
  assert.equal(movido.changed_count, 3);

  // Un renombrado cuyo destino sale del write-set es una violacion con ruta.
  const fuera = verifyDiffScope([{ status: "R090", path: "docs/README.md" }], scope);
  assert.equal(fuera.ok, false);
  assert.equal(fuera.violations[0].kind, "outside-write-paths");
  assert.equal(fuera.violations[0].path, "docs/README.md");

  // Un borrado dentro de un forbidden gana sobre "fuera del write-set".
  const recorte = unitBase();
  recorte.scope.write_paths = ["src/**"];
  recorte.scope.forbidden_paths = ["src/migrations/**"];
  const borradoProhibido = verifyDiffScope([{ status: "D", path: "src/migrations/001.sql" }],
    reviewCodeUnit(recorte).unit.scope);
  assert.deepEqual(borradoProhibido.violations.map((entry) => entry.kind), ["forbidden-path"]);

  // Entradas sin ruta utilizable se descartan en vez de contarse como cambio.
  assert.equal(verifyDiffScope([null, { status: "M" }, "src/a.mjs"], scope).changed_count, 1);
  assert.equal(verifyDiffScope([], scope).ok, true);
  assert.equal(verifyDiffScope(undefined, scope).ok, true);
});
