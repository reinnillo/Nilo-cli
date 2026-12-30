import test from "node:test";
import assert from "node:assert/strict";
import { pathMatchesPattern, reviewCodeUnit, unfulfillableExpectations, validateCodeUnit, verifyDiffScope } from "#execution/code-unit";

const valida = () => ({
  id: "CODE-UNIT-EJEMPLO",
  title: "Normalizar el parser de rutas",
  objective: { outcome: "El parser acepta rutas relativas y rechaza absolutas", non_goals: ["Reescribir el CLI"] },
  scope: {
    read_paths: ["src/**", "test/**"],
    write_paths: ["src/parser.mjs", "test/parser.test.mjs"],
    forbidden_paths: ["src/install.mjs"],
    max_files_changed: 3,
  },
  contract: {
    inputs: ["Una ruta como texto"],
    outputs: ["La ruta normalizada con separadores /"],
    invariants: ["Nunca devuelve una ruta absoluta"],
    edge_cases: ["Ruta vacia"],
  },
  implementation_guidance: { required: ["Usar scopedRelativePath"], forbidden: ["Usar eval"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["La suite de parser termina en verde"], test_command: "node --test test/parser.test.mjs" },
});

test("una unit valida se acepta y se normaliza", () => {
  const review = reviewCodeUnit({ ...valida(), title: "  Normalizar el parser de rutas  " });
  assert.equal(review.ok, true);
  assert.deepEqual(review.errors, []);
  assert.equal(review.unit.title, "Normalizar el parser de rutas");
  // La normalizacion deja exactamente la forma del esquema y rutas con /.
  assert.deepEqual(Object.keys(review.unit).sort(),
    ["acceptance", "contract", "id", "implementation_guidance", "objective", "scope", "title"]);
  const barras = reviewCodeUnit({ ...valida(), scope: { ...valida().scope, write_paths: ["src\\parser.mjs"], max_files_changed: 1 } });
  assert.deepEqual(barras.unit.scope.write_paths, ["src/parser.mjs"]);
});

test("VI1: visual_evidence es un directorio concreto dentro del proyecto y se conserva al normalizar", () => {
  const unit = valida();
  unit.acceptance.visual_evidence = "artifacts\\visual";
  assert.equal(validateCodeUnit(unit).acceptance.visual_evidence, "artifacts/visual");
  for (const directory of ["", null, 3, "../fuera", "/tmp/fuera", "C:\\tmp\\fuera", ".", "artifacts/**"]) {
    assert.throws(() => validateCodeUnit({ ...unit, acceptance: { ...unit.acceptance, visual_evidence: directory } }),
      /acceptance.visual_evidence/, String(directory));
  }
});

test("los errores de una unit incompleta se acumulan, no se cortan en el primero", () => {
  const unit = valida();
  delete unit.title;
  unit.id = "minusculas";
  unit.objective.outcome = "corto";
  unit.scope.max_files_changed = 0;
  unit.contract.outputs = [];
  unit.acceptance.checks = [];
  unit.telemetria = { activada: true };
  const review = reviewCodeUnit(unit);
  assert.equal(review.ok, false);
  assert.equal(review.unit, null);
  const texto = review.errors.join("; ");
  assert.match(texto, /id debe ser la referencia de la unit/);
  assert.match(texto, /title debe ser texto/);
  assert.match(texto, /objective\.outcome debe ser texto/);
  assert.match(texto, /scope\.max_files_changed debe ser un entero/);
  assert.match(texto, /contract\.outputs exige al menos 1/);
  assert.match(texto, /acceptance\.checks exige al menos 1/);
  assert.match(texto, /telemetria es una clave desconocida/);
  assert.ok(review.errors.length >= 7, `se esperaban todos los errores juntos, hubo ${review.errors.length}`);
  assert.throws(() => validateCodeUnit(unit), /^Error: CODE-UNIT-INVALID: .+; .+/s);
});

test("una unit ambigua se rechaza aunque cada campo por separado sea valido", () => {
  const anulada = reviewCodeUnit({ ...valida(), scope: { ...valida().scope, write_paths: ["src/api/**"], forbidden_paths: ["src/**"] } });
  assert.equal(anulada.ok, false);
  // El error nombra las dos rutas: sin eso no se sabe cual acotar.
  assert.match(anulada.errors.join("; "), /scope\.forbidden_paths src\/\*\* anula por completo scope\.write_paths src\/api\/\*\*/);

  const todo = reviewCodeUnit({ ...valida(), scope: { ...valida().scope, write_paths: ["**"], forbidden_paths: [] } });
  assert.equal(todo.ok, false);
  assert.match(todo.errors.join("; "), /abarca todo el repositorio: \*\*/);

  const contradictoria = reviewCodeUnit({ ...valida(),
    implementation_guidance: { required: ["Usar scopedRelativePath"], forbidden: ["Usar scopedRelativePath"], references: [] } });
  assert.equal(contradictoria.ok, false);
  assert.match(contradictoria.errors.join("; "), /exige y prohíbe lo mismo: Usar scopedRelativePath/);

  const duplicada = reviewCodeUnit({ ...valida(),
    scope: { ...valida().scope, read_paths: ["src/**", "src/**"] },
    acceptance: { checks: ["El mismo check", "El mismo check"], test_command: "node --test" } });
  assert.equal(duplicada.ok, false);
  assert.match(duplicada.errors.join("; "), /scope\.read_paths repite la ruta: src\/\*\*/);
  assert.match(duplicada.errors.join("; "), /acceptance\.checks repite la entrada: El mismo check/);
});

test("un forbidden_path que recorta un write_path mas amplio es la forma normal de acotar", () => {
  const recorte = reviewCodeUnit({ ...valida(),
    scope: { ...valida().scope, write_paths: ["src/**"], forbidden_paths: ["src/migrations/**"] } });
  assert.equal(recorte.ok, true, recorte.errors.join("; "));
  assert.deepEqual(recorte.unit.scope.forbidden_paths, ["src/migrations/**"]);

  // El recorte no es decorativo: en verificacion el forbidden gana dentro del write.
  const verificado = verifyDiffScope(["src/servicio.mjs", "src/migrations/001.mjs"], recorte.unit.scope);
  assert.equal(verificado.ok, false);
  assert.deepEqual(verificado.violations.map((entry) => entry.kind), ["forbidden-path"]);
  assert.equal(verificado.violations[0].path, "src/migrations/001.mjs");
  assert.equal(verifyDiffScope(["src/servicio.mjs"], recorte.unit.scope).ok, true);
});

test("el mismo patron literal en write_paths y forbidden_paths se rechaza", () => {
  const repetido = reviewCodeUnit({ ...valida(),
    scope: { ...valida().scope, write_paths: ["src/parser.mjs"], forbidden_paths: ["src/parser.mjs"], max_files_changed: 1 } });
  assert.equal(repetido.ok, false);
  assert.match(repetido.errors.join("; "),
    /scope\.forbidden_paths src\/parser\.mjs anula por completo scope\.write_paths src\/parser\.mjs/);
});

test("un forbidden_path que anula por completo un write_path se rechaza nombrando ambas rutas", () => {
  const muerto = reviewCodeUnit({ ...valida(),
    scope: { ...valida().scope, write_paths: ["src/api/**", "test/**"], forbidden_paths: ["src/**"] } });
  assert.equal(muerto.ok, false);
  const texto = muerto.errors.join("; ");
  assert.match(texto, /scope\.forbidden_paths src\/\*\* anula por completo scope\.write_paths src\/api\/\*\*/);
  // El write que sobrevive no genera error: se rechaza el write-set muerto, no la lista entera.
  assert.equal(/anula por completo scope\.write_paths test\/\*\*/.test(texto), false);

  const literal = reviewCodeUnit({ ...valida(),
    scope: { ...valida().scope, write_paths: ["src/parser.mjs"], forbidden_paths: ["src/**"], max_files_changed: 1 } });
  assert.equal(literal.ok, false);
  assert.match(literal.errors.join("; "),
    /scope\.forbidden_paths src\/\*\* anula por completo scope\.write_paths src\/parser\.mjs/);
});

test("un test_command con sintaxis de shell se rechaza", () => {
  for (const command of ["npm test | tee salida.txt", "npm test && npm run lint", "npm test; echo fin",
    "npm test > salida.txt", "npm test $PWD"]) {
    const review = reviewCodeUnit({ ...valida(), acceptance: { checks: ["ok con margen"], test_command: command } });
    assert.equal(review.ok, false, command);
    assert.match(review.errors.join("; "), /test_command no puede usar shell/);
  }
  assert.equal(reviewCodeUnit({ ...valida(), acceptance: { checks: ["ok con margen"], test_command: "npm test" } }).ok, true);
});

test("verifyDiffScope nombra la ruta concreta que se salio del alcance", () => {
  const scope = { read_paths: ["src/**"], write_paths: ["src/**", "test/**"], forbidden_paths: ["src/install.mjs"], max_files_changed: 3 };

  const fuera = verifyDiffScope(["src/a.mjs", "docs/README.md"], scope);
  assert.equal(fuera.ok, false);
  assert.equal(fuera.changed_count, 2);
  assert.deepEqual(fuera.violations.map((entry) => entry.kind), ["outside-write-paths"]);
  assert.equal(fuera.violations[0].observed, "docs/README.md");
  assert.equal(fuera.violations[0].expected, "sólo rutas dentro de write_paths: src/**, test/**");

  // Una ruta prohibida gana sobre "fuera del write-set" y no se duplica.
  const prohibida = verifyDiffScope([{ status: "M", path: "src/install.mjs" }], scope);
  assert.deepEqual(prohibida.violations.map((entry) => entry.kind), ["forbidden-path"]);
  assert.match(prohibida.violations[0].expected, /ninguna ruta dentro de forbidden_paths: src\/install\.mjs/);

  const exceso = verifyDiffScope(["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"], scope);
  assert.equal(exceso.ok, false);
  const limite = exceso.violations.find((entry) => entry.kind === "max-files-changed");
  assert.equal(limite.expected, "como máximo 3 archivos existentes modificados");
  assert.equal(limite.observed, "4 archivos existentes modificados");
  assert.equal(limite.path, undefined);

  assert.equal(verifyDiffScope(["src/a.mjs", "src/a.mjs"], scope).changed_count, 1, "la misma ruta dos veces es un archivo");
  assert.equal(verifyDiffScope(["src/a.mjs", "test/a.test.mjs"], scope).ok, true);
});

// T1 (22.8.0): `max_files_changed` cuenta lo que existía en la base. Lo creado
// dentro de la reserva va en `files_created` y no agranda la unit.
test("JU3: la evidencia que deja la prueba no cuenta para el máximo; el código dentro de su carpeta, lo de fuera y lo prohibido, sí", () => {
  const scope = { write_paths: ["src/**", "capturas/**"], forbidden_paths: ["capturas/privado/**"], max_files_changed: 1 };
  const capturas = Array.from({ length: 220 }, (_, index) => `capturas/movil/estado-${index}.png`);
  const mide = (paths, evidence = "capturas") => verifyDiffScope(paths, scope, { evidence });
  assert.equal(mide(["src/a.mjs", ...capturas, "capturas/consola.json"]).ok, true, "ni para su máximo ni para el de toda entrega");
  assert.equal(mide(["src/a.mjs", "src/b.mjs", ...capturas]).violations[0].kind, "max-files-changed", "dos de código no caben en uno");
  assert.equal(mide(["src/a.mjs", "capturas/generador.mjs"]).ok, false, "declarar una carpeta de código como capturas no la salta");
  assert.equal(mide(["src/a.mjs", ...capturas], null).ok, false, "sin declararla, cuenta como siempre");
  assert.equal(mide(["src/a.mjs", "capturas-viejas/x.png"]).violations[0].kind, "outside-write-paths");
  assert.equal(mide(["capturas/privado/x.png"]).violations[0].kind, "forbidden-path", "una ruta prohibida reprueba siempre");
});

test("verifyDiffScope no cuenta lo creado dentro de write_paths y sí lo de fuera, lo borrado y lo renombrado", () => {
  const scope = { write_paths: ["src/pages/**", "test/**"], forbidden_paths: ["src/pages/legado/**"], max_files_changed: 1 };
  const partes = ["src/pages/Cabecera.jsx", "src/pages/Filtros.jsx", "src/pages/Tabla.jsx", "src/pages/Pie.jsx", "src/pages/Estado.jsx"];
  // Partir UsoFotos.jsx en cinco nuevos: un archivo existente cambia y cinco nacen.
  const partir = verifyDiffScope(["src/pages/UsoFotos.jsx", ...partes], scope, { created: partes });
  assert.equal(partir.ok, true, JSON.stringify(partir.violations));
  assert.deepEqual(partir.files_created, partes);
  assert.equal(partir.changed_count, 6);
  // Sin saber qué es nuevo (una entrega anterior a T1), todo cuenta como antes.
  assert.equal(verifyDiffScope(["src/pages/UsoFotos.jsx", ...partes], scope).ok, false);
  // Lo nuevo fuera de la reserva es una violación y además cuenta.
  const fuera = verifyDiffScope(["src/pages/UsoFotos.jsx", "src/lib/nuevo.js"], scope, { created: ["src/lib/nuevo.js"] });
  assert.deepEqual(fuera.violations.map((entry) => entry.kind), ["outside-write-paths", "max-files-changed"]);
  assert.deepEqual(fuera.files_created, []);
  // Lo nuevo en una ruta prohibida tampoco se descuenta.
  const prohibido = verifyDiffScope(["src/pages/legado/x.jsx"], scope, { created: ["src/pages/legado/x.jsx"] });
  assert.deepEqual(prohibido.violations.map((entry) => entry.kind), ["forbidden-path"]);
  assert.deepEqual(prohibido.files_created, []);
  // Borrar es cambiar un archivo existente; renombrar, borrar uno y crear otro.
  assert.equal(verifyDiffScope(["src/pages/UsoFotos.jsx", "src/pages/Viejo.jsx"], scope).ok, false);
  const renombrar = verifyDiffScope(["src/pages/Viejo.jsx", "src/pages/Nuevo.jsx"], scope, { created: ["src/pages/Nuevo.jsx"] });
  assert.equal(renombrar.ok, true);
  // Una unit sólo de pruebas nuevas cabe en cualquier tope.
  assert.equal(verifyDiffScope(["test/a.test.mjs", "test/b.test.mjs"], scope, { created: ["test/a.test.mjs", "test/b.test.mjs"] }).ok, true);
  // El tope de toda entrega sigue en 200 entre modificados y nuevos.
  const muchos = Array.from({ length: 201 }, (_, index) => `src/pages/p${index}.jsx`);
  const tope = verifyDiffScope(muchos, scope, { created: muchos });
  assert.equal(tope.ok, false);
  assert.match(tope.violations[0].expected, /200 archivos entre modificados y nuevos/);
});

test("pathMatchesPattern distingue prefijo de directorio y glob", () => {
  assert.equal(pathMatchesPattern("src/a.mjs", "src"), true);
  assert.equal(pathMatchesPattern("src2/a.mjs", "src"), false, "el prefijo es de directorio, no de cadena");
  assert.equal(pathMatchesPattern("src", "src"), true);
  assert.equal(pathMatchesPattern("src\\a.mjs", "src/**"), true);
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/**"), true);
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*"), false);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/*.mjs"), true);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/?.mjs"), true);
  assert.equal(pathMatchesPattern("src/ab.mjs", "src/?.mjs"), false);
  assert.equal(pathMatchesPattern("cualquier/cosa", "**"), true);
  // El punto es literal, no comodin de regex.
  assert.equal(pathMatchesPattern("srcXa.mjs", "src/a.mjs"), false);
});

test("** entre barras absorbe cero directorios y sigue distinguiendo * de **", () => {
  // `src/**/*.mjs` es la forma idiomatica y la que produce cualquier glob
  // estandar. Si no nombra `src/index.mjs`, un cambio DENTRO del write-set se
  // reporta como violacion: el harness marca pending_scope_failure, no ejecuta
  // el test_command, quema la ronda y a la tercera escala con un diagnostico
  // falso.
  assert.equal(pathMatchesPattern("src/index.mjs", "src/**/*.mjs"), true);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/**/*.mjs"), true);
  assert.equal(pathMatchesPattern("src/a/b.mjs", "src/**/*.mjs"), true);
  assert.equal(pathMatchesPattern("src/a/b/c.mjs", "src/**/*.mjs"), true);
  assert.equal(pathMatchesPattern("src/a.txt", "src/**/*.mjs"), false);
  assert.equal(pathMatchesPattern("otro/a.mjs", "src/**/*.mjs"), false);
  assert.equal(pathMatchesPattern("srcx/a.mjs", "src/**/*.mjs"), false, "la barra sigue siendo obligatoria");

  // Bordes: patron que empieza por `**/` y patron que termina en `**`.
  assert.equal(pathMatchesPattern("x.mjs", "**/x.mjs"), true);
  assert.equal(pathMatchesPattern("a/b/x.mjs", "**/x.mjs"), true);
  assert.equal(pathMatchesPattern("a/b/otro.mjs", "**/x.mjs"), false);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/**"), true);
  assert.equal(pathMatchesPattern("src/a/b.mjs", "src/**"), true);
  assert.equal(pathMatchesPattern("src", "src/**"), false);

  // La distincion entre * (un segmento) y ** (varios) es la base de
  // forbiddenCancelsWrite y no se toca.
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*"), false);
  assert.equal(pathMatchesPattern("src/deep/a.mjs", "src/*/*"), true);
  assert.equal(pathMatchesPattern("src/a.mjs", "src/*"), true);

  // Consecuencia real: el cambio en la raiz del write-set no es violacion.
  const alcance = { read_paths: ["src/**"], write_paths: ["src/**/*.mjs"], forbidden_paths: [], max_files_changed: 3 };
  assert.equal(verifyDiffScope(["src/index.mjs"], alcance).ok, true);
  assert.equal(verifyDiffScope(["src/a/b.mjs"], alcance).ok, true);
  assert.equal(verifyDiffScope(["docs/README.md"], alcance).ok, false);
});


// Una unit puede nacer con un criterio que exige tocar algo que ella misma se
// prohíbe. Nadie lo decía hasta que el implementador se estrellaba contra su
// propio alcance en la primera ronda, habiendo estado escrito en la unit desde
// antes de delegarla.
test("code:unit:validate avisa del criterio que la unit no puede satisfacer", () => {
  const warnings = unfulfillableExpectations({
    scope: { write_paths: ["src/**"], forbidden_paths: ["src/legacy.mjs"] },
    acceptance: { checks: ["La suite test/helper.test.mjs termina en verde", "src/feature.mjs exporta normalizar()"] },
    contract: { invariants: ["Reescribe src/legacy.mjs para que use el helper"] },
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /test\/helper\.test\.mjs, fuera de write_paths/);
  assert.match(warnings[1], /src\/legacy\.mjs, que forbidden_paths prohíbe/);
});

// El ruido enseña a ignorar los avisos: una invariante que nombra una ruta para
// decir que no se toca está reforzando la prohibición, no pidiendo tocarla.
test("una invariante que refuerza la prohibición no genera aviso", () => {
  assert.deepEqual(unfulfillableExpectations({
    scope: { write_paths: ["src/**"], forbidden_paths: ["src/legacy.mjs"] },
    acceptance: { checks: ["src/feature.mjs exporta normalizar()"] },
    contract: { invariants: ["No cambia src/legacy.mjs", "Sin tocar test/helper.test.mjs"] },
  }), []);
});

test("la unit conforme no arrastra advertencias", () => {
  const review = reviewCodeUnit({
    id: "CODE-LIMPIA",
    title: "Anadir el helper de rutas",
    objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
    scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: [], max_files_changed: 3 },
    contract: { inputs: ["Una ruta como texto"], outputs: ["Una funcion normalizar exportada"],
      invariants: ["No cambia la firma publica del modulo"], edge_cases: ["Ruta vacia"] },
    implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
    acceptance: { checks: ["src/feature.mjs exporta normalizar()"], test_command: "node --test" },
  });
  assert.equal(review.ok, true, review.errors.join("; "));
  assert.deepEqual(review.warnings, []);
});

// F1 (22.8.0): `intent: "refactor"` declara que la unit conserva el comportamiento.
test("una unit intent refactor exige «cambiar el comportamiento» en non_goals y no admite salidas nuevas; change es la de siempre", () => {
  const base = valida();
  const refactor = (overrides = {}) => reviewCodeUnit({ ...base, intent: "refactor",
    objective: { ...base.objective, non_goals: ["Cambiar el comportamiento de la pantalla"] }, ...overrides });
  const ok = refactor({ contract: { ...base.contract, outputs: ["UsoFotos.jsx partido en cinco archivos nuevos con la misma salida"] } });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(ok.unit.intent, "refactor");
  const sinDeclarar = reviewCodeUnit({ ...base, intent: "refactor" });
  assert.match(sinDeclarar.errors.join("; "), /non_goals «cambiar el comportamiento»/);
  const conNuevas = refactor({ contract: { ...base.contract, outputs: ["Una pantalla nueva de exportación"] } });
  assert.match(conNuevas.errors.join("; "), /no tiene salidas nuevas en contract\.outputs \(Una pantalla nueva de exportación\)/);
  assert.match(reviewCodeUnit({ ...base, intent: "rewrite" }).errors.join("; "), /intent debe ser change o refactor/);
  // Sin el campo, o con change, la unit no cambia de forma ni de huella.
  assert.equal("intent" in reviewCodeUnit(base).unit, false);
  assert.deepEqual(reviewCodeUnit({ ...base, intent: "change" }).unit, reviewCodeUnit(base).unit);
});
