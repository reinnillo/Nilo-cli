import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { PROBE_TYPE_IDS, listProbes, parseAccessLine, parseNginx, probeCatalog, probeParams, readProbe, runProbe,
  summarizeTrafficAt } from "#knowledge/probes";
import { REMOTE_SHELL_DENY } from "#autonomy/machine";
import { UNATTENDED_DENY } from "#autonomy/unattended";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-sondas-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-sondas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Sondas", scm: "none" }));
  return resolveProject(created);
}

/** Un ejecutor simulado: responde por el primer argumento y anota cada argv. */
function fakeExecutor(responses) {
  const calls = [];
  const executor = async (argv) => {
    calls.push(argv);
    const key = argv[0];
    const response = typeof responses[key] === "function" ? responses[key](argv) : responses[key];
    return response ?? { code: null, stdout: "", stderr: "", missing: true };
  };
  return { executor, calls };
}

async function explorationConfig(root, exploration) {
  const file = harnessPaths(root).config;
  const config = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...config, exploration: { ...config.exploration, ...exploration } }));
}

test("http sólo publica las rutas JSON permitidas para esa URL y descarta secretos sin guardar el cuerpo", async (t) => {
  const root = await fixture(t);
  const url = "http://localhost:3000/status";
  await explorationConfig(root, { http_fields: { [url]: ["ready", "nested.count", "credentials", "aws", "items.0.enabled"] } });
  const body = JSON.stringify({ ready: true, nested: { count: 3 }, credentials: { password: "abcdefghij" },
    aws: "AKIAABCDEFGHIJKLMNOP", ignored: "valor-no-permitido", items: [{ enabled: false }] });
  const fake = fakeExecutor({ curl: { code: 0, stdout: `${body}\n200\tapplication/json\t123\t`, stderr: "" } });
  const probe = await runProbe({ project: root, type: "http", params: { url, fields: "ready,nested.count,credentials,aws,items.0.enabled" }, executor: fake.executor });
  assert.deepEqual(probe.summary.fields, { ready: true, "nested.count": 3, "items.0.enabled": false });
  assert.deepEqual(probe.summary.discarded, ["credentials", "aws"]);
  assert.equal(probe.output_sha256, hash(`## curl\n${body}\n200\tapplication/json\t123\t`));
  const stored = JSON.stringify(await readProbe(root, probe.id));
  for (const value of ["abcdefghij", "AKIAABCDEFGHIJKLMNOP", "valor-no-permitido"]) assert.ok(!stored.includes(value));
  assert.equal(probe.excerpt, null);
  for (const params of [{ url, fields: "ignored" }, { url: `${url}/other`, fields: "ready" }]) {
    await assert.rejects(runProbe({ project: root, type: "http", params, executor: fake.executor }), /PROBE-FIELD-NOT-ALLOWED/);
  }
  assert.equal(fake.calls.length, 1, "la lista permitida se comprueba antes de ejecutar");
  assert.ok(!fake.calls[0].includes("/dev/null"));
  const invalid = await runProbe({ project: root, type: "http", params: { url, fields: "ready" },
    executor: fakeExecutor({ curl: { code: 0, stdout: "no es JSON\n200\ttext/plain\t10\t", stderr: "" } }).executor });
  assert.equal(invalid.status, "unavailable");
});

test("pm2env sólo publica presencia y booleanos de flags declarados del proceso pedido", async (t) => {
  const root = await fixture(t);
  await explorationConfig(root, { flags: ["A", "B", "C", "D", "E", "F", "SECRET"] });
  const stdout = JSON.stringify([{ name: "api", pm_id: 2, pm2_env: { env: { A: "true", B: "false", C: "0", D: "1", E: true, F: false,
    SECRET: "clave-sin-formato", PASSWORD: "valor-super-secreto", EMPTY: "", OTHER: "1" } } },
  { name: "otro", pm_id: 3, pm2_env: { env: { AJENA: "otro-secreto" } } }]);
  const fake = fakeExecutor({ pm2: { code: 0, stdout, stderr: "" } });
  const probe = await runProbe({ project: root, type: "pm2env", params: { process: "api" }, executor: fake.executor, platform: "linux" });
  assert.deepEqual(fake.calls, [["pm2", "jlist"]]);
  assert.deepEqual(probe.summary.variables, {
    A: { state: "set", value: true }, B: { state: "set", value: false }, C: { state: "set", value: false }, D: { state: "set", value: true },
    E: { state: "set", value: true }, F: { state: "set", value: false }, SECRET: { state: "set" }, PASSWORD: { state: "set" },
    EMPTY: { state: "unset" }, OTHER: { state: "set" },
  });
  assert.equal(probe.output_sha256, hash(`## pm2\n${stdout}`));
  assert.equal(probe.excerpt, null);
  const stored = JSON.stringify(await readProbe(root, probe.id));
  for (const value of ["clave-sin-formato", "valor-super-secreto", "otro-secreto", "AJENA"]) assert.ok(!stored.includes(value));
  const missing = await runProbe({ project: root, type: "pm2env", params: { process: "ausente" }, executor: fake.executor, platform: "linux" });
  assert.equal(missing.status, "unavailable");
  const windows = fakeExecutor({ "cmd.exe": { code: 0, stdout, stderr: "" } });
  const byId = await runProbe({ project: root, type: "pm2env", params: { process: "2" }, executor: windows.executor, platform: "win32" });
  assert.deepEqual(windows.calls, [["cmd.exe", "/d", "/s", "/c", "pm2 jlist"]]);
  assert.deepEqual(byId.summary.variables, probe.summary.variables);
});

test("http lee campos contra un servidor real sin persistir otros datos de la respuesta", async (t) => {
  const root = await fixture(t);
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ready: true, private: "secreto-desconocido" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/status`;
  await explorationConfig(root, { http_fields: { [url]: ["ready"] } });
  const probe = await runProbe({ project: root, type: "http", params: { url, fields: "ready" } });
  assert.equal(probe.status, "ok");
  assert.equal(probe.summary.status, 200);
  assert.deepEqual(probe.summary.fields, { ready: true });
  assert.ok(!JSON.stringify(await readProbe(root, probe.id)).includes("secreto-desconocido"));
});

async function answerProbe(root, choice = AUTHORIZE) {
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.at(-1);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice });
  return question;
}

test("db-read sólo ejecuta consultas declaradas y autorizadas por huella, redacta y vuelve a pedir permiso al cambiar", async (t) => {
  const root = await fixture(t);
  await explorationConfig(root, { queries: { totals: { command: "node query.mjs", description: "Totales" } } });
  const fake = fakeExecutor({ "node query.mjs": { code: 0, stdout: "total=42 password=abcdefghij", stderr: "" } });
  await assert.rejects(runProbe({ project: root, type: "db-read", params: { query: "totals" }, executor: fake.executor }), /PROBE-AUTHORIZATION-PENDING.*human-gate:answer/);
  assert.equal(fake.calls.length, 0);
  await answerProbe(root);
  const probe = await runProbe({ project: root, type: "db-read", params: { query: "totals" }, executor: fake.executor });
  assert.equal(probe.status, "ok");
  assert.equal(probe.command_sha256, hash("node query.mjs"));
  assert.equal(probe.output_sha256, hash("total=42 password=abcdefghij"));
  assert.match(probe.summary.output, /total=42 password=\[REDACTED\]/);
  assert.ok(!JSON.stringify(await readProbe(root, probe.id)).includes("abcdefghij"));
  await assert.rejects(runProbe({ project: root, type: "db-read", params: { query: "unknown" }, executor: fake.executor }), /PROBE-NOT-CONFIGURED/);
  await assert.rejects(runProbe({ project: root, type: "db-read", params: { query: "totals", sql: "DELETE" }, executor: fake.executor }), /PROBE-PARAM-UNKNOWN/);
  await explorationConfig(root, { queries: { totals: { command: "node changed.mjs", description: "Otro" } } });
  await assert.rejects(runProbe({ project: root, type: "db-read", params: { query: "totals" }, executor: fake.executor }), /PROBE-AUTHORIZATION-PENDING/);
  await answerProbe(root, DENY);
  await assert.rejects(runProbe({ project: root, type: "db-read", params: { query: "totals" }, executor: fake.executor }), /PROBE-AUTHORIZATION-DENIED/);
  assert.equal(fake.calls.length, 1);
});

test("db-read ejecuta realmente el comando del proyecto desde su raíz y recibe el entorno sin persistirlo", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "query.mjs"), 'console.log("total=" + (process.cwd() === process.env.EXPECTED_ROOT ? "42" : "mal")); console.log("password=" + process.env.QUERY_SECRET);');
  await explorationConfig(root, { queries: { totals: { command: 'node query.mjs', description: "Totales" } } });
  const options = { project: root, type: "db-read", params: { query: "totals" }, env: { ...process.env, EXPECTED_ROOT: root, QUERY_SECRET: "abcdefghij" } };
  await assert.rejects(runProbe(options), /PROBE-AUTHORIZATION-PENDING/);
  await answerProbe(root);
  const probe = JSON.parse(execFileSync(process.execPath, [CLI, "explore:probe", "--type", "db-read", "--query", "totals", "--project", root],
    { encoding: "utf8", env: options.env }));
  assert.equal(probe.status, "ok");
  assert.match(probe.summary.output, /total=42/);
  assert.ok(!JSON.stringify(probe).includes("abcdefghij"));
});

test("browser restringe dominios antes de ejecutar, requiere autorización y guarda cuatro artefactos con huellas", async (t) => {
  const root = await fixture(t);
  await explorationConfig(root, { browser: { command: "node browser.mjs", domains: ["app.example"] } });
  const calls = [];
  const screenshot = Buffer.from("89504e470d0a1a0a", "hex");
  const executor = async (argv, options) => {
    calls.push({ argv, options });
    await writeFile(join(options.env.NILO_PROBE_OUT, "screenshot.png"), screenshot);
    for (const name of ["console.json", "failed-requests.json", "accessibility.json"]) {
      await writeFile(join(options.env.NILO_PROBE_OUT, name), JSON.stringify({ message: "token=abcdefghij" }));
    }
    return { code: 0, stdout: "token=abcdefghij", stderr: "" };
  };
  const options = { project: root, type: "browser", params: { url: "https://app.example/status" }, executor };
  for (const url of ["https://app.example.evil.test/", "https://sub.app.example/", "https://other.example/", "https://app.example@evil.test/"]) {
    await assert.rejects(runProbe({ ...options, params: { url } }), /PROBE-URL-NOT-ALLOWED|PROBE-PARAM-INVALID/);
  }
  await assert.rejects(runProbe(options), /PROBE-AUTHORIZATION-PENDING/);
  assert.equal(calls.length, 0);
  await answerProbe(root);
  const probe = await runProbe(options);
  assert.equal(probe.status, "ok");
  assert.equal(probe.command_sha256, hash("node browser.mjs"));
  assert.equal(calls[0].options.env.NILO_PROBE_URL, options.params.url);
  assert.equal(probe.summary.artifacts.length, 4);
  const capture = probe.summary.artifacts.find((artifact) => artifact.name === "screenshot.png");
  assert.equal(capture.sha256, hash(screenshot));
  assert.deepEqual(await readFile(join(root, capture.path)), screenshot);
  assert.ok(!JSON.stringify(probe).includes("abcdefghij"));
  for (const artifact of probe.summary.artifacts.filter((entry) => entry.name.endsWith(".json"))) {
    const saved = await readFile(join(root, artifact.path), "utf8");
    assert.ok(!saved.includes("abcdefghij"));
    assert.match(saved, /REDACTED/);
    assert.equal(artifact.sha256, hash(JSON.stringify({ message: "token=abcdefghij" })));
  }
  assert.equal(await readFile(join(root, ".Nilo/exploration/probes", `${probe.id}.json`), "utf8").then((text) => text.includes("abcdefghij")), false);
  await explorationConfig(root, { browser: { command: "node other.mjs", domains: ["app.example"] } });
  await assert.rejects(runProbe(options), /PROBE-AUTHORIZATION-PENDING/);
  assert.equal(calls.length, 1);
});

test("browser queda unavailable si faltan artefactos o su JSON es inválido y elimina la salida temporal", async (t) => {
  const root = await fixture(t);
  await explorationConfig(root, { browser: { command: "node browser.mjs", domains: ["app.example"] } });
  let output; let invalid = false;
  const options = { project: root, type: "browser", params: { url: "https://app.example/" }, executor: async (_argv, { env }) => {
    output = env.NILO_PROBE_OUT;
    await writeFile(join(output, "console.json"), "dato privado");
    if (invalid) {
      await writeFile(join(output, "screenshot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
      for (const name of ["failed-requests.json", "accessibility.json"]) await writeFile(join(output, name), "[]");
    }
    return { code: 0, stdout: "", stderr: "" };
  } };
  await assert.rejects(runProbe(options), /PROBE-AUTHORIZATION-PENDING/);
  await answerProbe(root);
  const probe = await runProbe(options);
  assert.equal(probe.status, "unavailable");
  assert.match(probe.reason, /screenshot.png/);
  await assert.rejects(readFile(join(output, "console.json")), /ENOENT/);
  invalid = true;
  const malformed = await runProbe(options);
  assert.equal(malformed.status, "unavailable");
  assert.match(malformed.reason, /console.json no es JSON válido/);
  await assert.rejects(readFile(join(output, "console.json")), /ENOENT/);
});

test("browser ejecuta el adaptador real del proyecto con la URL y la carpeta de salida", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "browser.mjs"), `import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
await writeFile(join(process.env.NILO_PROBE_OUT, 'screenshot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
for (const name of ['console.json', 'failed-requests.json', 'accessibility.json']) {
  await writeFile(join(process.env.NILO_PROBE_OUT, name), JSON.stringify({ url: process.env.NILO_PROBE_URL }));
}`);
  await explorationConfig(root, { browser: { command: "node browser.mjs", domains: ["app.example"] } });
  const options = { project: root, type: "browser", params: { url: "https://app.example/status" } };
  await assert.rejects(runProbe(options), /PROBE-AUTHORIZATION-PENDING/);
  await answerProbe(root);
  const probe = JSON.parse(execFileSync(process.execPath, [CLI, "explore:probe", "--type", "browser", "--url", options.params.url, "--project", root], { encoding: "utf8" }));
  assert.equal(probe.status, "ok");
  const artifact = probe.summary.artifacts.find((entry) => entry.name === "accessibility.json");
  assert.equal(JSON.parse(await readFile(join(root, artifact.path), "utf8")).url, options.params.url);
});

/**
 * El catálogo es cerrado (X1, 18.0.0): el agente elige el tipo y sus parámetros,
 * nunca el comando, y un parámetro viaja como argumento aparte con su patrón.
 */
test("el catálogo de sondas es cerrado y cada tipo corre su consulta fija, con los parámetros como argumentos aparte", async (t) => {
  const root = await fixture(t);
  assert.deepEqual(PROBE_TYPE_IDS, ["inventory", "repos", "containers", "processes", "ports", "schedules", "proxy", "traffic", "schema", "storage", "compare",
    "usage", "definitions", "http", "pm2env", "db-read", "browser"]);
  assert.deepEqual(probeCatalog().map((entry) => entry.type), PROBE_TYPE_IDS);
  await assert.rejects(runProbe({ project: root, type: "shell", executor: fakeExecutor({}).executor }), /PROBE-TYPE-UNKNOWN/);
  // Un parámetro que no es del tipo, o que no cumple su patrón, no llega a ejecutarse.
  assert.throws(() => probeParams("ports", { command: "rm -rf /" }), /PROBE-PARAM-UNKNOWN/);
  for (const route of ["/api; rm -rf /", "/x$(id)", "/a`b`", "api/sin-barra", "/a|b"]) {
    assert.throws(() => probeParams("traffic", { route }), /PROBE-PARAM-INVALID/, route);
  }
  assert.throws(() => probeParams("traffic", {}), /PROBE-PARAM-REQUIRED/);
  assert.throws(() => probeParams("compare", { file: "--help", target: "/etc/x" }), /PROBE-PARAM-INVALID/, "un valor no puede pasar por flag");

  const { executor, calls } = fakeExecutor({ sh: { code: 0, stdout: "## first /var/log/nginx/access.log\n## lines\n", stderr: "" } });
  await runProbe({ project: root, type: "traffic", params: { route: "/api/old" }, executor, platform: "linux" });
  const [argv] = calls;
  assert.deepEqual(argv.slice(0, 2), ["sh", "-c"]);
  assert.doesNotMatch(argv[2], /\/api\/old/, "la ruta no se interpola en el script");
  assert.deepEqual(argv.slice(3), ["nilo-probe", "/api/old", "/var/log/nginx/access.log*"]);

  const ports = fakeExecutor({ ss: { code: 0, stdout: "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:3000 0.0.0.0:*\n", stderr: "" } });
  const probe = await runProbe({ project: root, type: "ports", executor: ports.executor, platform: "linux" });
  assert.deepEqual(ports.calls, [["ss", "-ltnH"]]);
  assert.deepEqual(probe.summary.listening, [80, 3000]);
  const windows = fakeExecutor({ netstat: { code: 0, stdout: "  TCP    0.0.0.0:135    0.0.0.0:0    LISTENING    1012\n  TCP    10.0.0.2:51000    1.1.1.1:443    ESTABLISHED    4\n", stderr: "" } });
  assert.deepEqual((await runProbe({ project: root, type: "ports", executor: windows.executor, platform: "win32" })).summary.listening, [135]);
});

test("cada corrida queda registrada con su id, tipo, host, hora, código de salida y el sha256 de su salida", async (t) => {
  const root = await fixture(t);
  const stdout = "LISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n";
  const probe = await runProbe({ project: root, type: "ports", executor: fakeExecutor({ ss: { code: 0, stdout, stderr: "" } }).executor, platform: "linux" });
  assert.match(probe.id, /^ports-[0-9a-f]{8}$/);
  assert.equal(probe.status, "ok");
  assert.equal(probe.exit_code, 0);
  assert.equal(probe.host, "local");
  assert.ok(Date.parse(probe.started_at) <= Date.parse(probe.finished_at));
  assert.equal(probe.output_sha256, hash(`## ss\n${stdout}`), "la huella es la de la salida entera");
  assert.equal(probe.output_bytes, Buffer.byteLength(`## ss\n${stdout}`));
  const stored = JSON.parse(await readFile(join(root, ".Nilo", "exploration", "probes", `${probe.id}.json`), "utf8"));
  assert.deepEqual(stored, probe);
  assert.deepEqual(await readProbe(root, probe.id), probe);
  assert.equal(await readProbe(root, "../config"), null, "un id que no es de sonda no se lee");
  assert.deepEqual((await listProbes(root)).filter((entry) => entry.type === "ports").map((entry) => entry.id), [probe.id]);
});

test("una sonda que no se puede correr queda unavailable con su motivo: sin el programa, sin permisos o sin consulta en la plataforma", async (t) => {
  const root = await fixture(t);
  const missing = await runProbe({ project: root, type: "containers", executor: fakeExecutor({}).executor, platform: "linux" });
  assert.equal(missing.status, "unavailable");
  assert.match(missing.reason, /no está docker en esta máquina/);
  assert.equal(missing.summary, null);

  const denied = await runProbe({ project: root, type: "proxy",
    executor: fakeExecutor({ nginx: { code: 1, stdout: "", stderr: "nginx: [alert] could not open error log file: open() \"/var/log/nginx/error.log\" failed (13: Permission denied)\n" } }).executor,
    platform: "linux" });
  assert.equal(denied.status, "unavailable");
  assert.equal(denied.exit_code, 1);
  assert.match(denied.reason, /nginx salió con 1: .*Permission denied/);

  const noLogs = await runProbe({ project: root, type: "traffic", params: { route: "/" },
    executor: fakeExecutor({ sh: { code: 3, stdout: "", stderr: "no hay access logs que leer\n" } }).executor, platform: "linux" });
  assert.equal(noLogs.status, "unavailable");
  assert.match(noLogs.reason, /no hay access logs que leer/);

  const windows = await runProbe({ project: root, type: "traffic", params: { route: "/" }, executor: fakeExecutor({}).executor, platform: "win32" });
  assert.equal(windows.status, "unavailable");
  assert.match(windows.reason, /traffic no tiene consulta en Windows/);

  // Un compose inválido es un resultado, no una sonda que no corrió.
  const invalid = await runProbe({ project: root, type: "definitions", params: { file: "compose.yaml" },
    executor: fakeExecutor({ docker: { code: 15, stdout: "", stderr: "service \"api\" refers to undefined volume datos\n" } }).executor, platform: "linux" });
  assert.equal(invalid.status, "ok");
  assert.deepEqual({ valid: invalid.summary.valid, problem: invalid.summary.problem }, { valid: false, problem: "service \"api\" refers to undefined volume datos" });
});

test("--host se retiró: explore:probe lo rechaza nombrando la vía nueva y ninguna sonda llama a ssh (X1, 22.0.0)", async (t) => {
  const root = await fixture(t);
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), "explore:probe", "--type", "ports", "--host", "prod", "--project", root],
    { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /PROBE-HOST-RETIRED: --host se retiró en 22\.0\.0[\s\S]*hub:join[\s\S]*initiative:share/);
  // Cada tipo corre en esta máquina: ningún argv empieza por ssh, scp ni rsync.
  const { executor, calls } = fakeExecutor({});
  for (const type of PROBE_TYPE_IDS) {
    const params = Object.fromEntries(probeCatalog().find((entry) => entry.type === type).params
      .filter((spec) => spec.required).map(({ name }) => [name, name === "url" ? "http://localhost:3000/" : name === "route" ? "/" : name === "days" ? "7" : "x"]));
    await runProbe({ project: root, type, params, executor, platform: "linux" }).catch(() => null);
  }
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((argv) => ["ssh", "scp", "rsync"].includes(argv[0])), []);
});

test("la sesión desatendida y la configuración local de cada proyecto llevan las reglas de denegación de ssh, scp y rsync (X1, 22.0.0)", async () => {
  for (const rule of REMOTE_SHELL_DENY) assert.ok(UNATTENDED_DENY.includes(rule), rule);
  // En cada herramienta de shell (1.3.0): en Windows sin Git Bash, Claude Code usa PowerShell.
  assert.deepEqual([...REMOTE_SHELL_DENY], ["Bash(ssh:*)", "PowerShell(ssh *)", "Bash(scp:*)", "PowerShell(scp *)", "Bash(rsync:*)", "PowerShell(rsync *)"]);
});

test("ninguna salida guarda un secreto en claro: el resumen y el extracto van redactados y el resto sólo deja su huella", async (t) => {
  const root = await fixture(t);
  const ps = ["root 1 node node server.js --password=s3cr3t-Valor-Largo",
    "app 2 worker worker --db postgres://admin:hunter2-largo@db:5432/app", "app 3 aws aws --key AKIAABCDEFGHIJKLMNOP",
    "app 4 cat -----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----"].join("\n");
  const probe = await runProbe({ project: root, type: "processes", executor: fakeExecutor({ ps: { code: 0, stdout: ps, stderr: "" } }).executor, platform: "linux" });
  assert.equal(probe.status, "ok");
  const stored = await readFile(join(root, ".Nilo", "exploration", "probes", `${probe.id}.json`), "utf8");
  for (const secret of ["s3cr3t-Valor-Largo", "hunter2-largo", "AKIAABCDEFGHIJKLMNOP", "MIIEowIBAAKCAQEA"]) assert.ok(!stored.includes(secret), secret);
  assert.equal(probe.output_sha256, hash(`## ps\n${ps}\n## pm2\n\n## systemd\n`), "la salida en claro sólo deja su huella");
  assert.equal(probe.summary.processes.length, 4, "la clave privada, redactada entera, ocupa una sola línea");

  // Por la CLI, lo que se imprime es el mismo registro: sin el secreto.
  const listing = execFileSync(process.execPath, [CLI, "explore:probe", "--project", root], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(listing).types.map((entry) => entry.type), PROBE_TYPE_IDS);
});

test("el tráfico separa personas, bots y el propio servidor en su ventana, y dice cuántos días cubren los logs", () => {
  const now = Date.parse("2026-10-26T12:00:00Z");
  const line = (ip, day, path, status, agent, referer = "-") => `${ip} - - [${day}/Oct/2026:10:00:00 +0000] "GET ${path} HTTP/1.1" ${status} 512 "${referer}" "${agent}"`;
  assert.deepEqual(parseAccessLine(line("1.2.3.4", "20", "/api/old", 200, "Mozilla/5.0")).who, "person");
  const output = ["## first /var/log/nginx/access.log.2.gz", line("9.9.9.9", "10", "/", 200, "Mozilla/5.0"),
    "## first /var/log/nginx/access.log", line("9.9.9.9", "24", "/", 200, "Mozilla/5.0"), "## lines",
    line("1.2.3.4", "12", "/api/old", 200, "Mozilla/5.0"), line("1.2.3.4", "21", "/api/old/x", 404, "Mozilla/5.0", "https://app.example/"),
    line("5.6.7.8", "22", "/api/old", 200, "Googlebot/2.1"), line("127.0.0.1", "23", "/api/old", 200, "curl/8.0"),
    line("1.2.3.4", "23", "/api/older", 200, "Mozilla/5.0")].join("\n");
  const summary = summarizeTrafficAt({ traffic: { code: 0, stdout: output, stderr: "" } }, { route: "/api/old" }, now);
  assert.deepEqual({ coverage: summary.coverage.days, requests: summary.requests, people: summary.people, bots: summary.bots, self: summary.self },
    { coverage: 16, requests: 3, people: 1, bots: 1, self: 1 }, "la del día 12 queda fuera de 7 días y /api/older no es /api/old");
  assert.deepEqual(summary.statuses, { 200: 2, 404: 1 });
  assert.deepEqual(summary.referers, [{ referer: "https://app.example/", times: 1 }]);
  const env = summarizeTrafficAt({ traffic: { code: 0, stdout: `## lines\n${line("1.2.3.4", "25", "/.env", 200, "Mozilla/5.0")}`, stderr: "" } }, { route: "/.env" }, now);
  assert.deepEqual(env.credential.sizes, [512], "un 200 a un nombre de credencial trae su tamaño para comprobarlo antes de alarmar");
});

test("el proxy vivo da cada ruta con su puerto y si escucha, y su diferencia con la fuente versionada", async (t) => {
  const root = await fixture(t);
  const app = "upstream api { server 127.0.0.1:3001; }\nserver {\n  listen 443 ssl;\n  server_name app.example;\n  location / { proxy_pass http://127.0.0.1:3000; }\n  location /api/ { proxy_pass http://api; }\n  location /old { proxy_pass http://127.0.0.1:4000/; }\n}\n";
  assert.deepEqual(parseNginx(app).map((server) => server.locations.map((route) => [route.path, route.ports])),
    [[["/", [3000]], ["/api/", [3001]], ["/old", [4000]]]]);
  await mkdir(join(root, "infra", "nginx"), { recursive: true });
  await writeFile(join(root, "infra", "nginx", "app.conf"), app.replace("4000", "4100"), "utf8");
  await writeFile(join(root, "infra", "nginx", "legacy.conf"), "server { listen 80; }\n", "utf8");
  const nginx = `nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\n# configuration file /etc/nginx/nginx.conf:\nhttp { include sites/*; }\n\n# configuration file /etc/nginx/sites/app.conf:\n${app}`;
  const { executor } = fakeExecutor({ nginx: { code: 0, stdout: nginx, stderr: "" },
    ss: { code: 0, stdout: "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 511 127.0.0.1:3001 0.0.0.0:*\n", stderr: "" } });
  const probe = await runProbe({ project: root, type: "proxy", params: { source: "infra/nginx" }, executor, platform: "linux" });
  assert.deepEqual(probe.summary.routes.map((route) => [route.location, route.listening]), [["/", true], ["/api/", true], ["/old", false]]);
  assert.equal(probe.summary.dead_routes, 1);
  assert.deepEqual(probe.summary.source, { directory: "infra/nginx", same: [], different: [{ live: "/etc/nginx/sites/app.conf", source: "infra/nginx/app.conf" }],
    only_live: ["/etc/nginx/nginx.conf"], only_source: ["infra/nginx/legacy.conf"] });
});

test("compare dice si el fichero del repo es el que corre, sólo por sha256", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "server.js"), "console.log('vivo')\n", "utf8");
  const digest = hash("console.log('vivo')\n");
  const { executor, calls } = fakeExecutor({ docker: { code: 0, stdout: `${digest}  /app/server.js\n`, stderr: "" } });
  const probe = await runProbe({ project: root, type: "compare", params: { file: "server.js", target: "/app/server.js", container: "api" }, executor, platform: "linux" });
  assert.deepEqual(calls, [["docker", "exec", "api", "sha256sum", "/app/server.js"]]);
  assert.deepEqual({ equal: probe.summary.equal, file: probe.summary.file_sha256, target: probe.summary.target_sha256 }, { equal: true, file: digest, target: digest });
});
