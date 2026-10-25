import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readHarnessConfig } from "#install/install";
import { auditValidationPlan } from "#quality/audit-validations";
import { getWorkItem } from "#work/work-items";
import { proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Desde dónde corre cada validación (5.18.0, E1).
 *
 * El cwd se decidía al aprobar, leyendo el texto del comando, y cada forma nueva
 * de comando pedía otro caso (#29, #58). La regla es una (`resolveOperationCwd`)
 * y la aplica la auditoría al elegir las validaciones del bloque. La tabla fija
 * el cwd que daba la regla antes de moverla: una forma que hoy funciona no
 * cambia de sitio.
 */

const SCOPE = "apps/api";
const FORMAS = [
  ["npm-lifecycle", "npm test", SCOPE],
  ["npm-run", "npm run lint", SCOPE],
  ["npm-run-solo-raiz", "npm run build:raiz", "."],
  ["npm-run-inexistente", "npm run nada", SCOPE],
  ["npm-workspace", "npm test --workspace=apps/api", "."],
  ["npm-prefix", "npm --prefix apps/api test", "."],
  ["pnpm-lifecycle", "pnpm test", SCOPE],
  ["pnpm-dir", "pnpm -C apps/api test", "."],
  ["pnpm-filter", "pnpm --filter api test", "."],
  ["yarn-lifecycle", "yarn test", SCOPE],
  ["yarn-cwd", "yarn --cwd apps/api test", "."],
  ["bun-run", "bun run lint", SCOPE],
  ["node-ruta-bajo-el-scope", "node apps/api/e2e/run.mjs", "."],
  ["node-ruta-relativa-al-scope", "node e2e/run.mjs", SCOPE],
  ["node-ruta-fuera-del-scope", "node tools/run.mjs", SCOPE],
  ["python-modulo", "python -m pytest", SCOPE],
  ["make", "make test", SCOPE],
];
const DECLARADO = ["cwd-declarado", "npm test", "apps/web"];

async function proyectoConPaquetes(parent) {
  const root = await proyecto(parent, "formas", { kind: "general" });
  await mkdir(join(root, "apps", "api", "e2e"), { recursive: true });
  await mkdir(join(root, "apps", "web"), { recursive: true });
  await mkdir(join(root, "tools"), { recursive: true });
  await writeFile(join(root, "package.json"),
    `${JSON.stringify({ name: "raiz", workspaces: ["apps/*"], scripts: { "build:raiz": "node -e 0" } }, null, 2)}\n`, "utf8");
  await writeFile(join(root, "apps", "api", "package.json"),
    `${JSON.stringify({ name: "api", scripts: { test: "node -e 0", lint: "node -e 0" } }, null, 2)}\n`, "utf8");
  await writeFile(join(root, "apps", "web", "package.json"), `${JSON.stringify({ name: "web", scripts: { test: "node -e 0" } }, null, 2)}\n`, "utf8");
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    ...FORMAS.map(([id, command]) => ({ id, category: "unit", scope: SCOPE, command })),
    { id: DECLARADO[0], category: "unit", scope: SCOPE, cwd: DECLARADO[2], command: DECLARADO[1] },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}
`, "utf8");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-CWD", goal: "Cambiar la API", risk: "medium", readSet: ["apps/**"],
    writeSet: ["apps/**"], acceptance: ["La API responde"], tests: ["node --version"] });
  return root;
}

async function cwdsDeLaAuditoria(root) {
  const { item } = await getWorkItem(root, "UNIT-CWD");
  const { validations } = await auditValidationPlan(root, await readHarnessConfig(root), [item]);
  return Object.fromEntries(validations.map((validation) => [validation.id, validation.cwd]));
}

test("la auditoría corre cada validación donde dice la regla, para cada forma de comando", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cwd-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyectoConPaquetes(parent);
  const esperado = Object.fromEntries([...FORMAS, DECLARADO].map(([id, , cwd]) => [id, cwd]));
  assert.deepEqual(await cwdsDeLaAuditoria(root), esperado);
});

test("un cwd declarado que no existe o sale del proyecto no se ejecuta", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cwd-fuera-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyectoConPaquetes(parent);
  const configPath = join(root, ".Nilo", "config.json");
  for (const cwd of ["apps/nada", "../fuera"]) {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.quality.validations = config.quality.validations.map((entry) => (entry.id === DECLARADO[0] ? { ...entry, cwd } : entry));
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}
`, "utf8");
    await assert.rejects(cwdsDeLaAuditoria(root), /cwd/, cwd);
  }
});
