import test from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * PT1, 1.6.1: las pruebas con techo de tiempo corren solas. Junto a otras miden
 * también a las demás. Entre las dos tandas de `npm test` corre cada fichero de
 * prueba una vez: ninguno se queda fuera al separar unos.
 */
const root = join(import.meta.dirname, "..");

test("npm test corre cada fichero una sola vez, y los de techo de tiempo de uno en uno", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const filesOf = (script) => [...script.matchAll(/(?:^|[\s"])(test\/[^\s"]+)/g)].flatMap(([, pattern]) => globSync(pattern, { cwd: root })).map((path) => path.replaceAll("\\", "/"));
  const timed = filesOf(scripts["test:time"]);
  assert.match(scripts["test:time"], /--test-concurrency=1\b/);
  assert.match(scripts.test, /npm run -s test:time && node --import \S+ --test --test-concurrency=4 /);
  assert.match(scripts.check, /npm run -s test /);
  assert.deepEqual([...timed, ...filesOf(scripts.test)].sort(), globSync("test/**/*.test.mjs", { cwd: root }).map((path) => path.replaceAll("\\", "/")).sort());
  // Quien compara contra el presupuesto de `next` mide tiempo: entra en la tanda que corre sola.
  const budget = globSync("test/*.test.mjs", { cwd: root }).map((path) => path.replaceAll("\\", "/")).filter((path) => readFileSync(join(root, path), "utf8").includes(`NEXT_TIME_BUDGET_MS ${"/"} 2`));
  assert.deepEqual(budget.filter((path) => !timed.includes(path)), []);
});
