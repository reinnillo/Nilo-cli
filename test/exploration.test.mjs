import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan } from "../src/install.mjs";
import { exploreProject, parseJsonc } from "../src/exploration.mjs";

async function project(files) {
  const parent = await mkdtemp(join(tmpdir(), "harness-exploration-"));
  const root = join(parent, "app"); await mkdir(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("un proyecto en produccion sin pruebas ni CI declara sus huecos", async (t) => {
  const data = await project({
    "package.json": { name: "tienda", dependencies: { express: "4.0.0", react: "18.0.0" } },
    "package-lock.json": { lockfileVersion: 3 },
    "src/server.js": "const express = require('express');",
    ".env": "DATABASE_URL=postgres://user:pass@host/db",
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  const gaps = report.gaps.map((entry) => entry.id);
  assert.ok(gaps.includes("sin-pruebas"), gaps.join(", "));
  assert.ok(gaps.includes("sin-ci"), gaps.join(", "));
  assert.ok(gaps.includes("sin-linter"), gaps.join(", "));
  assert.ok(gaps.includes("sin-readme"), gaps.join(", "));
  // El fichero existe, pero el proyecto no es un repositorio: no se puede
  // afirmar que este versionado, y no se afirma.
  assert.deepEqual(report.observed.env_files, [".env"]);
  assert.deepEqual(report.observed.tracked_env_files, []);
  assert.equal(gaps.includes("env-versionado"), false, "sin git no se puede afirmar que este versionado");
  assert.ok(gaps.includes("env-sin-control-de-versiones"), gaps.join(", "));

  assert.deepEqual(report.stack.languages, ["javascript"]);
  assert.deepEqual(report.stack.package_managers, ["npm"]);
  assert.deepEqual(report.stack.frameworks.sort(), ["express", "react"]);
});

test("lo que el proyecto sí tiene deja de reportarse como hueco", async (t) => {
  const data = await project({
    "package.json": { name: "app", devDependencies: { vitest: "1.0.0", eslint: "9.0.0" }, scripts: { test: "vitest" } },
    "pnpm-lock.yaml": "lockfileVersion: 9",
    "tsconfig.json": { compilerOptions: { strict: true } },
    "README.md": "# app",
    "SECURITY.md": "# seguridad",
    "src/index.ts": "export const x = 1;",
    "src/index.test.ts": "import { x } from './index';",
    ".github/workflows/ci.yml": "name: ci",
    ".env.example": "DATABASE_URL=",
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  assert.deepEqual(report.gaps.map((entry) => entry.id), []);
  assert.equal(report.stack.typescript_strict, true);
  assert.equal(report.stack.typescript_configs, 1);
  assert.equal(report.stack.typescript_strict_configs, 1);
  assert.deepEqual(report.stack.test_runners, ["vitest"]);
  assert.deepEqual(report.stack.linters, ["eslint"]);
  assert.equal(report.observed.ci_workflows, 1);
  assert.equal(report.observed.test_files, 1);
  // `.env.example` no es un secreto versionado.
  assert.deepEqual(report.observed.env_files, []);
});

test("la exploracion observa y propone, nunca decide", async (t) => {
  const data = await project({
    "package.json": { name: "app", dependencies: { next: "14.0.0" } },
    "yarn.lock": "# yarn",
    "Dockerfile": "FROM node:20",
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  // El metodo se declara en el propio informe para que nadie lo lea como
  // analisis: el Harness es un CLI y no interpreta.
  assert.equal(report.method, "deterministic-file-reads-only");
  assert.equal(report.interpretation, "architect");
  // Los hechos salen como propuesta: publicarlos exige knowledge:fact:publish
  // con aprobacion del propietario.
  const keys = report.proposed_facts.map((entry) => entry.key);
  assert.ok(keys.includes("stack.package_managers"));
  assert.ok(keys.includes("stack.frameworks"));
  for (const fact of report.proposed_facts) assert.ok(Array.isArray(fact.evidence));
  assert.equal(report.stack.containerized, true);
});

test("instalar sobre un proyecto existente trae su exploracion; sobre uno vacio no", async (t) => {
  const conCodigo = await project({
    "package.json": { name: "legacy" },
    "src/app.js": "module.exports = {};",
  }); t.after(conCodigo.cleanup);
  const plan = await buildInstallPlan({ project: conCodigo.root, name: "Legacy" });
  assert.ok(plan.exploration, "un proyecto con codigo debe explorarse al instalar");
  assert.ok(plan.exploration.gaps.some((entry) => entry.id === "sin-pruebas"));

  const vacio = await mkdtemp(join(tmpdir(), "harness-exploration-vacio-"));
  t.after(() => rm(vacio, { recursive: true, force: true }));
  const limpio = await buildInstallPlan({ project: vacio, name: "Nuevo" });
  assert.equal(limpio.exploration, null, "un proyecto vacio no tiene nada que explorar");
});

test("el recorrido ignora node_modules y no se sale del proyecto", async (t) => {
  const data = await project({
    "package.json": { name: "app" },
    "node_modules/left-pad/index.test.js": "// no es una prueba del proyecto",
    "src/a.js": "1",
  }); t.after(data.cleanup);
  const report = await exploreProject(data.root);
  assert.equal(report.observed.test_files, 0, "una prueba de una dependencia no cuenta como prueba del proyecto");
});

test("un .env solo se denuncia si git lo sigue de verdad", async (t) => {
  const data = await project({
    "package.json": { name: "app" },
    ".gitignore": ".env\n",
    ".env": "SECRET=1",
    "src/a.js": "1",
  }); t.after(data.cleanup);
  const git = (args) => execFileSync("git", args, { cwd: data.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);

  // Ignorado: es lo correcto y no debe alertar. Medido contra 5 proyectos
  // reales, los 9 ficheros .env encontrados estaban asi, y la version anterior
  // gritaba en los 5.
  const ignorado = await exploreProject(data.root);
  assert.deepEqual(ignorado.observed.env_files, [".env"]);
  assert.deepEqual(ignorado.observed.tracked_env_files, []);
  assert.equal(ignorado.gaps.some((entry) => entry.id.startsWith("env-")), false, JSON.stringify(ignorado.gaps));

  // Forzado dentro de git: ahi si es un hallazgo.
  git(["add", "-f", ".env"]); git(["commit", "-m", "env"]);
  const seguido = await exploreProject(data.root);
  assert.deepEqual(seguido.observed.tracked_env_files, [".env"]);
  const gap = seguido.gaps.find((entry) => entry.id === "env-versionado");
  assert.ok(gap, JSON.stringify(seguido.gaps));
  assert.match(gap.detail, /git sigue 1 fichero\(s\) \.env/);
});

test("un monorepo con manifiestos por servicio se detecta entero", async (t) => {
  // Medido sobre una plataforma real de 49 microservicios: tenia
  // `package-lock.json` en la raiz y ningun `package.json`, asi que mirar solo
  // la raiz devolvia lenguajes, frameworks, runners y linters vacios y
  // denunciaba "pruebas sin runner" sobre 103 ficheros de prueba reales.
  const data = await project({
    "package-lock.json": { lockfileVersion: 3 },
    "auth-service/package.json": { name: "auth", dependencies: { express: "4.0.0" }, devDependencies: { jest: "29.0.0" }, scripts: { test: "jest" } },
    "auth-service/src/index.js": "1",
    "auth-service/test/auth.test.js": "1",
    "auth-service/Dockerfile": "FROM node:20",
    "stock-service/package.json": { name: "stock", dependencies: { fastify: "4.0.0" }, devDependencies: { eslint: "9.0.0" } },
    "stock-service/src/index.js": "1",
    "frontend/package.json": { name: "web", dependencies: { next: "14.0.0", react: "18.0.0" } },
    "frontend/src/app.tsx": "1",
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  assert.equal(report.stack.packages, 3, "debe leer los tres manifiestos, no solo la raiz");
  assert.deepEqual(report.stack.languages, ["javascript"]);
  assert.deepEqual(report.stack.frameworks.sort(), ["express", "fastify", "next.js", "react"]);
  assert.deepEqual(report.stack.test_runners, ["jest"]);
  assert.deepEqual(report.stack.linters, ["eslint"]);
  // Un Dockerfile por servicio cuenta: la plataforma esta containerizada.
  assert.equal(report.stack.containerized, true);
  // Y con runner declarado por servicio, no se denuncia "pruebas sin runner".
  assert.equal(report.gaps.some((entry) => entry.id === "pruebas-sin-runner"), false, JSON.stringify(report.gaps));
  assert.equal(report.gaps.some((entry) => entry.id === "sin-linter"), false);
});

test("una propuesta de hecho sin evidencia no se emite", async (t) => {
  const data = await project({
    "package.json": { name: "app" },
    "src/a.js": "1",
  }); t.after(data.cleanup);
  const report = await exploreProject(data.root);
  // Proponer `stack.containerized: false` con evidencia vacia afirmaba una
  // ausencia como si fuera un hallazgo.
  assert.equal(report.stack.containerized, false);
  assert.equal(report.proposed_facts.some((entry) => entry.key === "stack.containerized"), false);
  for (const fact of report.proposed_facts) assert.ok(fact.evidence.length, `${fact.key} sin evidencia`);
});

test("un monorepo poliglota se cuenta y se describe sin inventar precision", async (t) => {
  // Forma real observada: 33 package.json, servicios en Python con
  // requirements.txt, npm y bun a la vez, y tsconfig por paquete.
  const data = await project({
    "package-lock.json": { lockfileVersion: 3 },
    "web/package.json": { name: "web", dependencies: { react: "18.0.0" } },
    "web/tsconfig.json": { compilerOptions: { strict: true } },
    "web/bun.lock": "",
    "api/package.json": { name: "api", dependencies: { express: "4.0.0" } },
    "api/tsconfig.json": { compilerOptions: {} },
    "auth-service/requirements.txt": "fastapi==0.1",
    "audit-service/requirements.txt": "flask==3.0",
    "src/a.js": "1",
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  // `packages` cuenta todo manifiesto de paquete, no solo los de node.
  assert.equal(report.stack.packages, 4);
  assert.equal(report.stack.node_packages, 2);

  // Con dos gestores, no se elige uno arbitrariamente y se llama "el gestor".
  assert.deepEqual(report.stack.package_managers.sort(), ["bun", "npm"]);
  const managers = report.proposed_facts.find((entry) => entry.key === "stack.package_managers");
  assert.deepEqual(managers.value.sort(), ["bun", "npm"]);
  assert.equal(report.proposed_facts.some((entry) => entry.key === "stack.package_manager"), false);

  // Un tsconfig estricto y otro no: se dice cuantos, no se resume a un booleano ciego.
  assert.equal(report.stack.typescript_configs, 2);
  assert.equal(report.stack.typescript_strict_configs, 1);
  assert.equal(report.stack.typescript_strict, false);
  const gap = report.gaps.find((entry) => entry.id === "typescript-no-estricto");
  assert.match(gap.detail, /1 de 2 tsconfig\.json/);
});

test("sin ningun tsconfig no se denuncia typescript no estricto", async (t) => {
  // Antes se leia solo la raiz: si no habia tsconfig arriba, `strict` daba false
  // y saltaba el hueco sin haber leido un solo fichero.
  const data = await project({
    "package.json": { name: "app", devDependencies: { typescript: "5.0.0" } },
    "src/a.ts": "export const a = 1;",
  }); t.after(data.cleanup);
  const report = await exploreProject(data.root);
  assert.equal(report.stack.typescript_configs, 0);
  assert.equal(report.gaps.some((entry) => entry.id === "typescript-no-estricto"), false, JSON.stringify(report.gaps));
});

test("un tsconfig con comentarios se lee: es JSONC, no JSON", async (t) => {
  // Observado en una plataforma real: `languages` incluia typescript y a la vez
  // `typescript_configs: 0`. Contradictorio. La causa era que tsconfig.json es
  // oficialmente JSONC y `JSON.parse` fallaba, y el fallo se tragaba en
  // silencio: el informe decia "no hay ninguno" cuando la verdad era "no pude
  // leerlos", y un `strict: true` entre comentarios se reportaba como no estricto.
  const data = await project({
    "package.json": { name: "app" },
    "web/tsconfig.json": '{\n  // opciones\n  "compilerOptions": {\n    "strict": true, /* estricto */\n  }\n}',
  }); t.after(data.cleanup);

  const report = await exploreProject(data.root);
  assert.ok(report.stack.languages.includes("typescript"));
  assert.equal(report.stack.typescript_configs, 1);
  assert.equal(report.stack.typescript_strict, true);
  assert.deepEqual(report.observed.unreadable_manifests, []);
  assert.equal(report.gaps.some((entry) => entry.id === "typescript-no-estricto"), false);
});

test("un // dentro de una cadena no es un comentario", () => {
  const parsed = parseJsonc('{ "url": "https://ejemplo.test/api", /* nota */ "path": "a//b" }');
  assert.equal(parsed.url, "https://ejemplo.test/api");
  assert.equal(parsed.path, "a//b");
});

test("un manifiesto ilegible se declara, no se calla", async (t) => {
  const data = await project({
    "package.json": { name: "app" },
    "roto/package.json": "{ esto no es json ni jsonc",
    "src/a.js": "1",
  }); t.after(data.cleanup);
  const report = await exploreProject(data.root);
  // No poder leerlo no es no tenerlo, y callarlo hace que el resto del informe
  // parezca mas completo de lo que es.
  assert.deepEqual(report.observed.unreadable_manifests, ["roto/package.json"]);
  const gap = report.gaps.find((entry) => entry.id === "manifiestos-ilegibles");
  assert.ok(gap, JSON.stringify(report.gaps));
  assert.match(gap.detail, /roto\/package\.json/);
});
