import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { asSuiteEntry, checkProjectContainer, containerTouched, runContainerChecks } from "#execution/container-check";
import { auditValidationPlan } from "#quality/audit-validations";
import { addQualityValidation, listQualityValidations } from "#quality/quality-validations";
import { gitIn } from "./support/code-cycle.mjs";

/** CM1 (1.8.0): lo que se guarda construye y arranca en su contenedor, y comprobarlo no toca lo que ya corre ni deja nada. */

async function project(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-contenedor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: directory, name: "contenedor" }));
  const root = await resolveProject(directory);
  await write(root, { ".gitignore": "/.Nilo/\n/AGENTS.md\n/CLAUDE.md\n.env\ninstalado/\n", ...files });
  gitIn(root, ["init", "-q"]);
  gitIn(root, ["config", "user.name", "Prueba"]);
  gitIn(root, ["config", "user.email", "prueba@example.com"]);
  commit(root);
  return root;
}
async function write(root, files) {
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
}
const commit = (root) => { gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-q", "-m", "cambio"]); };

test("un bloque que no cambia nada que entre en el contenedor no la corre", async (t) => {
  const root = await project(t, { "api/Dockerfile": "FROM alpine\n", "api/.dockerignore": "# notas\n**/*.md\n!LEEME.md\npruebas\n*.tmp\n" });
  const check = { file: "api/Dockerfile", context: "api" };
  const touched = (...paths) => containerTouched(root, check, paths);
  for (const path of ["api/src/a.js", "api/LEEME.md", "api/Dockerfile", "api/.dockerignore", "api/src/x.tmp", "api/pruebas-de-carga/a.js"]) assert.equal(await touched(path), true, path);
  for (const path of ["web/a.js", "apiario/a.js", "api/docs/guia.md", "api/pruebas/a.js", "api/x.tmp"]) assert.equal(await touched(path), false, path);
  assert.equal(await touched("web/a.js", "api/src/a.js"), true);
  assert.equal(await containerTouched(root, check, null), true, "sin saber qué cambió, se comprueba");
  const config = { quality: { validations: [{ id: "container", category: "container", scope: "api", command: "nilo quality:container --id container", container: check }] } };
  const plan = async (paths) => auditValidationPlan(root, config, [{ id: "U1", risk: "low" }], { paths });
  assert.deepEqual([(await plan(["api/a.js"])).containers.map((entry) => entry.id), (await plan(["api/a.js"])).validations], [["container"], []]);
  const skipped = await plan(["web/a.js"]);
  assert.deepEqual([skipped.containers, skipped.skipped.map((entry) => entry.reason)], [[], ["nada de lo que cambió entra en el contenedor"]]);
});

test("se registra con su orden, y sin Docker no reprueba: queda como no comprobada con su motivo", async (t) => {
  const root = await project(t, { Dockerfile: "FROM alpine\n" });
  await assert.rejects(addQualityValidation({ project: root, id: "contenedor", category: "container", scope: ".", command: "docker build .", apply: true }), /QUALITY-VALIDATION-CONTAINER/);
  await assert.rejects(checkProjectContainer({ project: root }), /CONTAINER-FILE-REQUIRED/);
  await assert.rejects(checkProjectContainer({ project: root, file: "../Dockerfile" }), /--file/);
  const path = process.env.PATH;
  process.env.PATH = dirname(process.execPath);
  t.after(() => { process.env.PATH = path; });
  const [{ result }] = await runContainerChecks(root, { checks: [{ id: "container", container: { file: "Dockerfile" } }], mount: () => assert.fail("sin Docker no se monta nada") });
  assert.deepEqual(result, { status: "UNCHECKED", why: "este equipo no tiene Docker" });
});

const IMAGE = "alpine:latest";
const docker = (() => { try { execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 20_000 }); return true; } catch { return false; } })();
const real = { skip: docker ? false : `necesita Docker con la imagen ${IMAGE}`, timeout: 600_000 };
const run = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Lo de otra prueba de contenedores que corra a la vez no es de ésta. */
const nothingLeft = () => { for (const kind of [["ps", "-a"], ["network", "ls"], ["volume", "ls"], ["image", "ls"]]) assert.equal(run(...kind, "-q", "--filter", `label=nilo.check.pid=${process.pid}`), "", `queda algo: ${kind[0]}`); };
const SERVE = "while true; do echo hola | nc -l -p 8080; done";

test("de verdad: el fichero que no se guarda, el programa que se cae y el que no contesta, cada uno con su causa", real, async (t) => {
  const root = await project(t, { Dockerfile: `FROM ${IMAGE}\nCOPY manifiesto instalado/dependencia /app/\nCMD ["sh", "-c", "${SERVE}"]\n`, manifiesto: "1\n", "instalado/dependencia": "sólo está en este equipo\n" });
  const check = (options = {}) => checkProjectContainer({ project: root, file: "Dockerfile", ...options });
  const missing = await check({ port: 8080 });
  assert.deepEqual([missing.status, missing.cause], ["FAIL", "container-build"]);
  assert.match(missing.output, /instalado\/dependencia/, missing.output || "lo instalado en el equipo no está, y dice cuál falta");
  await assert.rejects(check({ apply: true }), /CONTAINER-NOT-PROVEN: no se registró, porque ahora no pasa: container-build/);

  await write(root, { Dockerfile: `FROM ${IMAGE}\nCOPY manifiesto /app/\nCMD ["sh", "-c", "${SERVE}"]\n` });
  const good = await check({ port: 8080, apply: true });
  assert.deepEqual([good.status, good.checked, good.registered, good.uncommitted], ["PASS", "arrancó y contesta en su puerto", true, ["Dockerfile"]]);
  assert.deepEqual((await listQualityValidations(root)).validations.find((entry) => entry.id === "container").container, { file: "Dockerfile", port: 8080 });
  commit(root);
  assert.equal((await checkProjectContainer({ project: root })).status, "PASS", "sin --file repite la registrada");

  await write(root, { Dockerfile: `FROM ${IMAGE}\nCMD ["sh", "-c", "echo falta CLAVE; exit 3"]\n` });
  const fallen = await check();
  assert.deepEqual([fallen.cause, fallen.detail, fallen.output], ["container-start", "el contenedor se cerró nada más arrancar (código 3)", "falta CLAVE"]);
  const entry = asSuiteEntry({ id: "container", command: "x", units: ["U1"], result: { status: "FAIL", ...fallen } });
  assert.deepEqual([entry.exit_code, entry.cause, entry.stderr.split("\n").at(-1)], [1, "container-start", "container-start: el contenedor se cerró nada más arrancar (código 3)"]);

  await write(root, { Dockerfile: `FROM ${IMAGE}\nCMD ["sleep", "600"]\n` });
  assert.equal((await check({ port: 8080, readyMs: 3_000 })).detail, "nadie contesta en el puerto 8080 tras 3 s", "que Docker acepte la conexión no es que el programa conteste");

  await write(root, { Dockerfile: `FROM ${IMAGE}\nHEALTHCHECK --interval=1s --retries=1 CMD test -n "$CLAVE"\nCMD ["sleep", "600"]\n`, ".env.example": "CLAVE=de-ejemplo\n" });
  assert.match((await check()).detail, /su comprobación de salud falla/);
  assert.equal((await check({ envFile: ".env.example" })).checked, "arrancó y su comprobación de salud pasa");
  assert.equal((await check({ buildOnly: true })).checked, "se construye; no se comprobó que arranque");
  nothingLeft();
});

test("de verdad: un compose arranca aparte de lo que ya corre, sin tocarle el nombre, los puertos, la imagen ni los datos", real, async (t) => {
  const name = `nilo-prueba-${process.pid}`;
  t.after(() => { for (const args of [["compose", "-p", name, "down", "-v", "--rmi", "local"], ["volume", "rm", "-f", `${name}-datos`], ["rmi", "-f", `${name}:actual`]]) try { run(...args); } catch { /* ya no está */ } });
  const compose = (extra = "") => `services:
  web:
    build: .
    image: ${name}:actual
    container_name: ${name}
    env_file: .env
    restart: always
    ports: ["127.0.0.1:18743:8080"]
    volumes: ["datos:/datos"]
    depends_on: { prepara: { condition: service_completed_successfully } }
  prepara:
    image: ${name}:actual
    build: .
    command: ["sh", "-c", "echo $\${HOSTNAME} >> /datos/quien"]
    volumes: ["datos:/datos"]
${extra}volumes:
  datos: { name: ${name}-datos }
`;
  const root = await project(t, { Dockerfile: `FROM ${IMAGE}\nCMD ["sh", "-c", "${SERVE}"]\n`, "compose.yml": compose(), ".env.example": "MODO=prueba\n", ".env": "MODO=de-verdad\n" });
  execFileSync("docker", ["compose", "-p", name, "up", "-d", "--build"], { cwd: root, stdio: "ignore" });
  const inUse = () => [run("inspect", "-f", "{{.Id}} {{.State.StartedAt}}", name), run("image", "inspect", "-f", "{{.Id}}", `${name}:actual`), run("exec", name, "cat", "/datos/quien")];
  const before = inUse();
  const check = (options = {}) => checkProjectContainer({ project: root, file: "compose.yml", envFile: ".env.example", ...options });
  assert.match((await check({ envFile: undefined })).output, /\.env/, "el .env del equipo no se guarda");
  await write(root, { Dockerfile: `FROM ${IMAGE}\nRUN echo nueva > /version\nCMD ["sh", "-c", "${SERVE}"]\n` });
  const good = await check({ port: 8080 });
  assert.deepEqual([good.status, good.checked], ["PASS", "arrancó y contesta en su puerto"], JSON.stringify(good));
  assert.deepEqual(inUse(), before, "lo que ya corría sigue igual");
  assert.match((await check({ port: 9999 })).detail, /ningún servicio de compose\.yml abre el puerto 9999/);

  await write(root, { "compose.yml": compose(`  otro:\n    image: ${IMAGE}\n    volumes: ["/var/run/docker.sock:/s"]\n`) });
  const outside = await check();
  assert.equal(outside.status, "UNCHECKED");
  assert.match(outside.why, /arrancarlo tocaría el equipo: otro monta \/var\/run\/docker\.sock/);
  assert.equal((await check({ buildOnly: true })).status, "PASS");
  await write(root, { "compose.yml": compose(`  otro:\n    image: ${IMAGE}\n    command: ["sh", "-c", "echo sin base; exit 1"]\n`) });
  const fallen = await check();
  assert.deepEqual([fallen.cause, fallen.detail, fallen.output], ["container-start", "otro se cerró nada más arrancar (código 1)", "sin base"]);
  nothingLeft();
});
