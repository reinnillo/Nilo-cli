import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { projectInventory } from "#execution/move/inventory";
import { packProject, rehearsePackage } from "#execution/move/pack";
import { AUTHORIZE, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { gitIn } from "./support/code-cycle.mjs";

/** MU1 (1.8.0): un proyecto en marcha se guarda entero y cifrado, se instala en un Docker vacío y se compara; lo que no se entiende se nombra. */

async function project(t, files) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-mudanza-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}));
  const created = join(directory, "tienda");
  for (const [path, content] of Object.entries({ ".gitignore": "/.Nilo/\n/AGENTS.md\n/CLAUDE.md\n.env\nsubidas/\nnode_modules/\n", ...files })) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), content);
  }
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "tienda" }));
  const root = await resolveProject(created);
  for (const args of [["init", "-q"], ["config", "user.name", "Prueba"], ["config", "user.email", "prueba@example.com"], ["add", "-A"], ["commit", "-q", "-m", "inicio"]]) gitIn(root, args);
  return { directory, root };
}

/** Un Docker de mentira: contesta lo que diría el de verdad de un compose en marcha. */
const pretend = (root, { config, boxes }) => async (args) => {
  const reply = (stdout, code = 0) => ({ code, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "" });
  if (args[0] === "ps") return reply(boxes.map((_, index) => `c${index}`).join("\n"));
  if (args[0] === "inspect") return reply(boxes.map(({ service, running = true, env = [], image = "sha256:1", files = join(root, "compose.yml") }, index) => ({ Id: `c${index}`, Image: image, State: { Running: running },
    Config: { Env: env, Labels: { "com.docker.compose.project": "tienda", "com.docker.compose.service": service, "com.docker.compose.project.working_dir": root, "com.docker.compose.project.config_files": files } } })));
  if (args[0] === "image") return reply("sha256:1");
  return reply(config);
};

test("lo que no se sabe copiar se nombra con lo que hay que hacer, y lo que git guarda no se copia dos veces", async (t) => {
  const { root } = await project(t, { "compose.yml": "services: {}\n", "conf/nginx.conf": "x\n", ".env": "CLAVE=1\n", "subidas/foto.jpg": "foto\n", "node_modules/a/index.js": "a\n" });
  const volume = (source, target = "/d") => ({ type: "volume", source, target });
  const bind = (source, target = "/d") => ({ type: "bind", source, target });
  const services = {
    web: { image: "tienda-web", environment: { API: "https://usuario:secreta@api.ejemplo.com/v1", DB: "postgres://u:p@db:5432/x" }, ports: [{ published: "8080", target: 80 }], volumes: [bind(join(root, "conf")), bind(join(root, "subidas")), bind("/etc/localtime"), bind("/srv/fotos"), volume("cache"), { type: "volume", target: "/anon" }] },
    db: { image: "postgres:16", volumes: [volume("datos")] },
    vieja: { image: "mysql:8", volumes: [volume("viejos")] },
    fija: { image: "nginx@sha256:abc" },
  };
  const config = { name: "tienda", services, volumes: { datos: { name: "tienda_datos" }, viejos: { name: "tienda_viejos" }, cache: { name: "tienda_cache" } }, networks: { proxy: { name: "proxy", external: true } } };
  const boxes = [{ service: "web", image: "sha256:0" }, { service: "db", env: ["POSTGRES_USER=ana"] }, { service: "vieja" }, { service: "fija" }];
  const inspect = async (mount) => ({ postgres: /datos/.test(mount), base: /viejos/.test(mount) ? "MySQL" : null });
  const look = (over = {}, options = {}) => projectInventory(root, { docker: pretend(root, { config, boxes, ...over }), inspect, ...options });
  const { refused } = await look();
  for (const expected of [/web usa \/srv\/fotos, que está fuera.*--leave \/srv\/fotos/, /web guarda datos sin nombre en \/anon/, /base que no sé copiar en marcha \(MySQL\).*stop vieja/, /fija está fijado por su huella/, /web no usa la última versión/]) assert.ok(refused.some((line) => expected.test(line)), `${expected}\n${refused.join("\n")}`);
  assert.equal(refused.length, 5);

  delete services.fija;
  services.web.volumes.pop();
  boxes[0].image = "sha256:1";
  boxes[2].running = false;
  const good = await look({}, { leave: ["/srv/fotos"] });
  assert.deepEqual(good.refused, []);
  assert.deepEqual(good.stores.map(({ kind, place, user }) => [kind, place, user]), [["files", "subidas", undefined], ["files", "tienda_cache", undefined], ["postgres", "tienda_datos", "ana"], ["files", "tienda_viejos", undefined]]);
  assert.ok(good.files.includes("conf/nginx.conf") && good.files.includes(".env"));
  assert.ok(!good.files.some((path) => /subidas|node_modules|\.Nilo/.test(path)));
  const stays = good.stays.join("\n");
  assert.match(stays, /api\.ejemplo\.com/);
  assert.match(stays, /proxy la comparte/);
  assert.match(stays, /dejaste atrás: \/srv\/fotos/);
  assert.doesNotMatch(stays, /secreta|usuario/);
  await assert.rejects(look({ boxes: [] }), /MOVE-NOTHING-RUNNING/);
  assert.match((await look({ boxes: [{ service: "web", files: "/otra/compose.yml" }] })).refused[0], /fuera del proyecto/);
});

const docker = (() => { try { for (const image of ["postgres:16-alpine", "docker:29-dind-rootless"]) execFileSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 20_000 }); return true; } catch { return false; } })();
test("de verdad: se guarda, se ensaya y coincide; con una fila de menos el ensayo dice la tabla, y nada sale en claro", { skip: docker ? false : "necesita Docker con postgres:16-alpine y docker:29-dind-rootless", timeout: 1_200_000 }, async (t) => {
  const { directory, root } = await project(t, {
    "compose.yml": `name: nilo-tienda
services:
  db:
    image: postgres:16-alpine
    environment: { POSTGRES_USER: ana, POSTGRES_PASSWORD: "$\{CLAVE_BASE}", POSTGRES_DB: tienda }
    volumes: ["datos:/var/lib/postgresql/data", "./inicio:/docker-entrypoint-initdb.d:ro"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U ana -h 127.0.0.1"], interval: 1s, retries: 60 }
  web:
    build: .
    env_file: .env
    depends_on: { db: { condition: service_healthy } }
    volumes: ["./subidas:/subidas", "cola:/cola"]
volumes: { datos: {}, cola: {} }
`,
    Dockerfile: `FROM postgres:16-alpine\nENTRYPOINT ["sh", "-c", "PGPASSWORD=$CLAVE_BASE psql -h db -U ana tienda -c 'select count(*) from pedidos' && test -s /subidas/foto.jpg && exec sleep 100000"]\n`,
    "inicio/tablas.sql": `CREATE ROLE lector LOGIN PASSWORD 'otra-clave-secreta';\nCREATE TABLE pedidos (id serial PRIMARY KEY, nota text);\nCREATE SCHEMA "Con Mayúsculas";\nCREATE TABLE "Con Mayúsculas"."Clientes" (id int);\nGRANT SELECT ON pedidos TO lector;\nCREATE DATABASE informes;\n`,
    ".env": "CLAVE_BASE=clave-muy-secreta-123\n", "subidas/foto.jpg": "una foto\n", "subidas/con espacio/ñandú.txt": "otra\n",
  });
  const env = { ...process.env, NILO_HOME: join(directory, "casa") };
  const compose = (...args) => execFileSync("docker", ["compose", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { execFileSync("docker", ["compose", "-p", "nilo-tienda", "down", "-v", "--rmi", "local"], { stdio: "ignore" }); } catch { /* ya no está */ } });
  compose("up", "-d", "--build", "--wait");
  compose("exec", "-T", "db", "psql", "-U", "ana", "-d", "tienda", "-c", "INSERT INTO pedidos (nota) SELECT 'nota privada ' || g FROM generate_series(1, 500) g; INSERT INTO \"Con Mayúsculas\".\"Clientes\" VALUES (1), (2);");
  compose("exec", "-T", "web", "sh", "-c", "echo pendiente > /cola/uno");

  const pack = () => packProject({ project: root, env });
  await assert.rejects(pack(), /HUMAN-GATE-AUTHORIZATION-PENDING/, "leer los datos y las claves pide permiso");
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.header === "Copia total");
  assert.match(question.question, /^«nilo project:pack»: /);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: AUTHORIZE });
  const report = await pack();
  assert.equal(report.status, "PASS", JSON.stringify(report, null, 2));
  assert.deepEqual([...report.rehearsal.checked].sort(), ["Arrancar", "Base de datos: db", "Datos: cola", "Datos: subidas", "Ficheros del proyecto", "Programas"]);
  await assert.rejects(pack(), /HUMAN-GATE-AUTHORIZATION-PENDING/, "el permiso valía una vez");

  const files = await readdir(report.package);
  assert.ok(["LEEME.txt", "herramienta.tar", "instalar.sh", "plan.age", "imagenes.age", "proyecto.age"].every((file) => files.includes(file)), files.join());
  for (const file of files) {
    const bytes = await readFile(join(report.package, file));
    for (const secret of ["clave-muy-secreta-123", "otra-clave-secreta", "nota privada", "Con Mayúsculas"]) assert.ok(!bytes.includes(secret), `${file} enseña ${secret}`);
  }
  assert.doesNotMatch(JSON.stringify(report), /AGE-SECRET-KEY|clave-muy-secreta/);
  const left = () => execFileSync("docker", ["ps", "-aq", "--filter", "label=nilo=ensayo"], { encoding: "utf8" }) + execFileSync("docker", ["volume", "ls", "-q", "--filter", "name=nilo-ensayo-"], { encoding: "utf8" });
  assert.equal(left(), "");

  // Una clave que no es, y un paquete tocado.
  const other = join(directory, "otra.clave");
  await writeFile(other, "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ\n");
  assert.match((await rehearsePackage({ folder: report.package, key: other, env })).why, /clave no abre este paquete/);
  await missingRow(report, env);
  const short = await rehearsePackage({ folder: report.package, key: report.key, env });
  assert.equal(short.status, "FAIL");
  assert.match(short.why, /no está igual:\ntienda\|public\.pedidos\|501\n[^]*en su lugar:\ntienda\|public\.pedidos\|500\n[^]*no coincide la base db/);
  assert.equal(left(), "");
});

/** El mismo paquete con una lista que espera una fila más: lo que se ve si la copia trae una menos. */
async function missingRow({ package: folder, key }, env) {
  const run = (script, options) => execFileSync("docker", ["run", "--rm", "-i", "--network", "none", "-v", `${folder}:/p:ro`, "-v", `${key}:/k:ro`, "nilo-mudanza:1", "sh", "-c", script], { env, maxBuffer: 1 << 26, ...options });
  const changed = run('mkdir /tmp/q; age -d -i /k /p/plan.age | tar -xf - -C /tmp/q; sed -i "s/public.pedidos|500/public.pedidos|501/" /tmp/q/*.lista; tar -C /tmp/q -cf - . | age -r "$(age-keygen -y /k)"');
  await writeFile(join(folder, "plan.age"), changed);
}
