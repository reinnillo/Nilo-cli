import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "#core/json";
import { qualityExecutionContext } from "#execution/execution";
import { operationScope } from "#execution/execution-policy";
import { buildQualityPlan } from "#quality/quality";
import { claimWorkItem } from "#work/claims";
import { gitIn, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Desde dónde corre cada validación (5.18.0, E1).
 *
 * El cwd se decidía al aprobar, leyendo el texto del comando, así que el plan
 * que firma el propietario y lee el auditor no decía dónde iba a correr nada, y
 * cada forma nueva de comando pedía otro caso (#29, #58). Ahora se resuelve al
 * construir el plan y queda en cada validación. La tabla fija el cwd que daba la
 * regla antes de moverla: una forma que hoy funciona no cambia de sitio, ni su
 * operación de hash.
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

/** Ejecutables de mentira para las toolchains que la máquina no tenga: la ejecución los resuelve en el PATH. */
async function toolchains(parent) {
  const bin = join(parent, "bin");
  await mkdir(bin, { recursive: true });
  for (const name of ["pnpm", "yarn", "bun", "python", "make"]) {
    if (process.platform === "win32") await writeFile(join(bin, `${name}.cmd`), "@exit /b 0\r\n", "utf8");
    else await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
  }
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previous}`;
  return () => { process.env.PATH = previous; };
}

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
    // Las categorías rotan para que el plan quede READY con cualquier riesgo derivado.
    ...FORMAS.map(([id, command], index) => ({ id, category: ["unit", "integration", "build", "lint"][index % 4], scope: SCOPE, command })),
    { id: DECLARADO[0], category: "unit", scope: SCOPE, cwd: DECLARADO[2], command: DECLARADO[1] },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-CWD", goal: "Cambiar la API", risk: "medium", readSet: ["apps/**"],
    writeSet: ["apps/**"], acceptance: ["La API responde"], tests: ["node --version"] });
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-m", "paquetes"]);
  const base = gitIn(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "apps", "api", "index.mjs"), "export const api = 1;\n", "utf8");
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-m", "candidato"]);
  const claim = await claimWorkItem({ project: root, id: "UNIT-CWD", owner: "dev-cwd", role: "developer", ttlSeconds: 900 });
  return { root, base, claim };
}

const validaciones = (plan) => [...plan.required, ...plan.recommended, ...plan.prohibited_unless_justified];

const AISLADO = { enforces_network: true, isolates_credentials: true, confines_workspace: true };

async function operaciones(root, planPath, claim) {
  const { execution } = await qualityExecutionContext({ project: root, qualityPlan: planPath, runner: AISLADO,
    claimId: claim.claim_id, owner: claim.owner });
  return Object.fromEntries(execution.operations.map((operation) => [operation.id.replace(/^validation:/, ""),
    { cwd: operation.cwd, hash: sha256(operationScope(operation)) }]));
}

test("el plan dice dónde corre cada validación, y es donde corre", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cwd-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  t.after(await toolchains(parent));
  const { root, base, claim } = await proyectoConPaquetes(parent);
  const { path, plan } = await buildQualityPlan({ project: root, id: "UNIT-CWD", base });
  const planPath = relative(root, path).replaceAll("\\", "/");

  const enPlan = Object.fromEntries(validaciones(plan).map((validation) => [validation.id, validation.resolved_cwd]));
  const esperado = Object.fromEntries([...FORMAS, DECLARADO].map(([id, , cwd]) => [id, cwd]));
  assert.deepEqual(enPlan, esperado, "el plan no declara el cwd de cada validación o lo resuelve distinto");
  const ejecutadas = await operaciones(root, planPath, claim);
  assert.deepEqual(Object.fromEntries(Object.entries(ejecutadas).map(([id, entry]) => [id, entry.cwd])), esperado,
    "la ejecución no corre donde dice el plan");

  // Un plan persistido antes de 5.18.0 no trae el cwd: se ejecuta con la regla, que da lo mismo y el mismo hash.
  const antiguo = JSON.parse(await readFile(path, "utf8"));
  for (const validation of validaciones(antiguo)) delete validation.resolved_cwd;
  await writeFile(path, JSON.stringify(antiguo), "utf8");
  assert.deepEqual(await operaciones(root, planPath, claim), ejecutadas);
});

test("un cwd resuelto que sale del proyecto no se ejecuta", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cwd-fuera-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  t.after(await toolchains(parent));
  const { root, base, claim } = await proyectoConPaquetes(parent);
  const { path } = await buildQualityPlan({ project: root, id: "UNIT-CWD", base });
  const plan = JSON.parse(await readFile(path, "utf8"));
  plan.required[0].resolved_cwd = "../fuera";
  await writeFile(path, JSON.stringify(plan), "utf8");
  await assert.rejects(qualityExecutionContext({ project: root, qualityPlan: relative(root, path).replaceAll("\\", "/"), runner: AISLADO,
    claimId: claim.claim_id, owner: claim.owner }), /cwd/);
});
