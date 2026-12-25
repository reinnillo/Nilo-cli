import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { folderWatchProblem, watchFolders } from "#core/watch-folders";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { REPORT_FILE } from "#knowledge/exploration-report";
import { remoteHelp } from "#view/launch";
import { startViewServer } from "#view/server";
import { describePolling, watchState } from "#view/watch";

/**
 * La página se abre y se pone al día aunque el sistema no deje vigilar más
 * ficheros, y escucha antes de leer el proyecto (IW3, 1.8.0).
 */

const settle = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check, what) {
  const limit = Date.now() + 30_000;
  while (!check()) { assert.ok(Date.now() < limit, what); await settle(10); }
}
const failure = (code) => Object.assign(new Error(`${code}: watch`), { code });
const exhausted = () => { throw failure("ENOSPC"); };

/** De lo último abierto a lo primero: en Windows una carpeta observada no se borra. */
function teardown(t) {
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  return (step) => steps.push(step);
}

async function folder(defer) {
  const root = await mkdtemp(join(tmpdir(), "nilo-vigilar-"));
  defer(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("un vigilante por carpeta, no por fichero, y si el sistema se queda sin ellos lo dice y suelta los que puso", async (t) => {
  const root = await folder(teardown(t));
  await mkdir(join(root, "a", "b"), { recursive: true });
  await mkdir(join(root, "locks"));
  for (let index = 0; index < 20; index += 1) await writeFile(join(root, "a", "b", `${index}.json`), "{}");
  const open = new Set();
  const limited = (limit) => (path) => {
    if (open.size >= limit) throw failure("ENOSPC");
    const watcher = Object.assign(new EventEmitter(), { close: () => open.delete(watcher) });
    open.add(watcher);
    return watcher;
  };
  const watcher = watchFolders(root, { observe: limited(10), skip: (path) => path.endsWith("locks") });
  assert.equal(open.size, 3, "la raíz, a y a/b");
  watcher.close();
  assert.equal(open.size, 0);
  assert.throws(() => watchFolders(root, { observe: limited(2) }), { code: "ENOSPC" });
  assert.equal(open.size, 0, "no deja vigilantes sueltos");
  assert.equal(folderWatchProblem(root, { observe: limited(2) }), "ENOSPC");
  assert.equal(folderWatchProblem(root, { observe: limited(10) }), null);
});

test("en Linux no se pierde ningún cambio: ficheros, carpetas nuevas ya llenas, borradas, creadas otra vez y movidas", { skip: process.platform !== "linux" && "el observador por carpetas sólo se usa en Linux" }, async (t) => {
  const defer = teardown(t);
  const root = await folder(defer);
  await mkdir(join(root, "work", "queue"), { recursive: true });
  const seen = new Set();
  const watcher = watchFolders(root, {}, (_, name) => seen.add(name));
  defer(() => watcher.close());
  const sees = (name) => until(() => seen.has(name), `${name} no llegó; llegaron ${[...seen].join(", ")}`);
  await writeFile(join(root, "work", "queue", "uno.json"), "1"); await sees("work/queue/uno.json");
  for (const round of ["primera", "segunda"]) {
    seen.clear();
    // La carpeta se llena en el mismo instante en que nace: aún no hay quien la vigile.
    await mkdir(join(root, "work", "nueva", "dentro"), { recursive: true });
    await writeFile(join(root, "work", "nueva", "dentro", "dos.json"), round);
    await sees("work/nueva/dentro/dos.json");
    seen.clear();
    await writeFile(join(root, "work", "nueva", "dentro", "tres.json"), round); await sees("work/nueva/dentro/tres.json");
    await rm(join(root, "work", "nueva"), { recursive: true }); await sees("work/nueva");
  }
  await until(() => watcher.size === 3, `quedan ${watcher.size} vigilantes`);
  await rename(join(root, "work", "queue"), join(root, "work", "history")); await sees("work/history/uno.json");
  seen.clear();
  await writeFile(join(root, "work", "history", "cuatro.json"), "4"); await sees("work/history/cuatro.json");
  assert.equal(watcher.size, 3);
});

test("sin poder vigilar, al arrancar o después, se compara el estado: ve lo nuevo, lo cambiado y lo borrado, y no lo que no es estado", async (t) => {
  const defer = teardown(t);
  const cases = { "al arrancar": () => ({ observe: exhausted, lose: () => {} }), "el segundo vigilante": () => {
    let calls = 0; const closed = [];
    return { observe: () => { if (++calls > 1) exhausted(); return Object.assign(new EventEmitter(), { close: () => closed.push(calls) }); }, lose: () => assert.equal(closed.length, 1, "el primero se suelta") };
  }, "después de arrancar": () => {
    const watchers = [];
    return { observe: () => { const watcher = Object.assign(new EventEmitter(), { close() {} }); watchers.push(watcher); return watcher; }, lose: () => watchers[0].emit("error", failure("EMFILE")) };
  } };
  for (const [name, build] of Object.entries(cases)) {
    const root = await folder(defer);
    await mkdir(join(root, ".Nilo", "runtime", "locks"), { recursive: true });
    await writeFile(join(root, ".Nilo", "viejo.json"), "1"); await writeFile(join(root, ".Nilo", "sobra.json"), "1");
    const { observe, lose } = build();
    const bursts = []; const problems = [];
    const stop = watchState(root, { observe, debounceMs: 5, pollMs: 20, onChange: (paths) => bursts.push(paths), onPolling: (problem) => problems.push(problem) });
    lose();
    await until(() => bursts.length === 1, `${name}: se relee una vez al perder la vigilancia`);
    assert.deepEqual(bursts[0], [], name);
    await writeFile(join(root, ".Nilo", "runtime", "locks", "control.lock"), "1");
    await writeFile(join(root, ".Nilo", "nuevo.json"), "1"); await writeFile(join(root, ".Nilo", "viejo.json"), "cambiado");
    await rm(join(root, ".Nilo", "sobra.json")); await writeFile(join(root, REPORT_FILE), "# Informe");
    const expected = [join(root, ".Nilo", "nuevo.json"), join(root, ".Nilo", "viejo.json"), join(root, ".Nilo", "sobra.json"), join(root, REPORT_FILE)].sort();
    await until(() => new Set(bursts.flat()).size >= expected.length, `${name}: ${JSON.stringify(bursts)}`);
    await settle(80);
    assert.deepEqual([...new Set(bursts.flat())].sort(), expected, name);
    assert.equal(problems.length, 1, `${name}: se dice una vez`);
    stop();
    const count = bursts.length;
    await writeFile(join(root, ".Nilo", "tarde.json"), "1"); await settle(80);
    assert.equal(bursts.length, count, `${name}: al parar no sigue mirando`);
  }
  assert.match(describePolling({ code: "ENOSPC", every_seconds: 5 }), /cada 5 segundos.*max_user_watches/);
  assert.doesNotMatch(describePolling({ code: "EACCES", every_seconds: 5 }), /sysctl/);
});

async function installed(defer) {
  const created = join(await folder(defer), "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Grande" }));
  return resolveProject(created);
}

function subscribe(url) {
  const events = [];
  return new Promise((resolve, reject) => {
    const request = get(new URL("/api/events", url), (response) => {
      let buffer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        buffer += chunk;
        for (let end; (end = buffer.indexOf("\n\n")) !== -1; buffer = buffer.slice(end + 2)) {
          const name = /^event: (.*)$/m.exec(buffer.slice(0, end))?.[1];
          if (name) events.push({ name, data: JSON.parse(/^data: (.*)$/m.exec(buffer.slice(0, end))[1]) });
        }
      });
      resolve({ events, named: (name) => events.filter((event) => event.name === name).map((event) => event.data), close: () => request.destroy() });
    });
    request.on("error", reject);
  });
}

test("sin vigilancia la página abre, lo dice y se pone al día", async (t) => {
  const defer = teardown(t);
  const root = await installed(defer);
  const view = await startViewServer({ project: root, port: 0, watching: { observe: exhausted, pollMs: 50, debounceMs: 5 } });
  defer(() => view.close());
  assert.equal(view.live.watching().code, "ENOSPC", "quien la lanza lo sabe al momento");
  const stream = await subscribe(view.url);
  defer(() => stream.close());
  await until(() => stream.named("ready").length, "el modelo no llegó");
  assert.match(stream.named("ready")[0].polling.message, /no deja vigilar más ficheros/);
  await view.live.idle(); await settle(200);
  await writeFile(join(root, REPORT_FILE), "# Informe");
  const { recordUsage } = await import("#runtime/usage-ledger");
  await recordUsage(root, { source: "external-run", provider: "codex", model: "gpt-5.5", run_id: "ext-1", tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 } });
  await until(() => stream.named("update").some((update) => update.sections.includes("usage")), "el cambio no llegó a la página");
});

test("se escucha antes de leer el proyecto, y si no se puede leer la página dice por qué y se recupera", async (t) => {
  const defer = teardown(t);
  const root = await installed(defer);
  const { projectView } = await import("#view/project-view");
  let release; let attempts = 0;
  const slow = new Promise((resolve) => { release = resolve; });
  const build = async (path) => {
    attempts += 1;
    if (attempts === 1) { await slow; throw new Error("estado ilegible"); }
    const view = await projectView(path);
    return { view, generated_at: view.generated_at, hashes: view.section_hash };
  };
  const view = await startViewServer({ project: root, port: 0, watching: { build, observe: exhausted, pollMs: 60_000, debounceMs: 5 } });
  defer(() => view.close());
  assert.equal((await fetch(view.url)).status, 200, "la página abre con el modelo a medio construir");
  const stream = await subscribe(view.url);
  defer(() => stream.close());
  assert.deepEqual(stream.events, []);
  release();
  await until(() => stream.named("build-error").length, "el error no llegó a la página");
  assert.equal(stream.named("build-error")[0].message, "estado ilegible");
  const late = await subscribe(view.url);
  defer(() => late.close());
  view.live.rebuild();
  await until(() => stream.named("ready").length && late.named("ready").length, "al poder leerse, la página recibe el modelo");
  assert.equal(stream.named("ready")[0].view.project.name, "Grande");
});

test("por SSH se dice cómo traer la página al equipo de uno; en su propio equipo, nada", () => {
  assert.deepEqual(remoteHelp("http://127.0.0.1:4317/", {}), {});
  for (const env of [{ SSH_CONNECTION: "10.0.0.2 5 10.0.0.1 22" }, { SSH_TTY: "/dev/pts/0" }]) {
    assert.match(remoteHelp("http://127.0.0.1:4318/", env).remote, /ssh -N -L 4318:127\.0\.0\.1:4318 USUARIO@SERVIDOR.*http:\/\/127\.0\.0\.1:4318\//);
  }
});
