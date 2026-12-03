import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { desktopPath, loginShellPath } from "../desktop/system-path.mjs";

test("la aplicación encuentra ubicaciones habituales aun cuando el escritorio entrega un PATH mínimo", () => {
  assert.equal(desktopPath({ platform: "darwin", path: "/usr/bin:/bin", home: "/Users/Ana" }),
    "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:/Users/Ana/.local/bin");
  assert.equal(desktopPath({ platform: "linux", path: "/usr/bin:/usr/local/bin", home: "/home/ana" }),
    "/usr/bin:/usr/local/bin:/home/ana/.local/bin");
  assert.equal(desktopPath({ platform: "win32", path: "C:\\Windows;C:\\Program Files\\nodejs", home: "C:\\Users\\Ana", appData: "C:\\Users\\Ana\\AppData\\Roaming", programFiles: "C:\\Program Files" }),
    "C:\\Windows;C:\\Program Files\\nodejs;C:\\Users\\Ana\\AppData\\Roaming\\npm;C:\\Users\\Ana\\.local\\bin");
});

test("en Linux suma el PATH de la shell del usuario, donde nvm deja Node, sin duplicar rutas", () => {
  assert.equal(desktopPath({ platform: "linux", path: "/usr/bin", shellPath: "/home/ana/.nvm/versions/node/v22.1.0/bin:/usr/bin", home: "/home/ana" }),
    "/usr/bin:/home/ana/.nvm/versions/node/v22.1.0/bin:/usr/local/bin:/home/ana/.local/bin");
});

function fakeShell(output, { fail = false, hang = false } = {}) {
  const calls = [];
  const spawnProcess = (shell, args) => {
    calls.push([shell, args]);
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.kill = () => child.emit("close", null);
    setImmediate(() => { if (fail) child.emit("error", new Error("ENOENT")); else if (!hang) { child.stdout.emit("data", output); child.emit("close", 0); } });
    return child;
  };
  return { spawnProcess, calls };
}

test("lee el PATH de la shell interactiva ignorando lo que imprima su configuración, y no se bloquea si falla", async () => {
  const ok = fakeShell("Bienvenido\n__NILO_PATH__/home/ana/.nvm/bin:/usr/bin__NILO_PATH__");
  assert.equal(await loginShellPath({ shell: "/bin/zsh", spawnProcess: ok.spawnProcess }), "/home/ana/.nvm/bin:/usr/bin");
  assert.equal(ok.calls[0][0], "/bin/zsh");
  assert.deepEqual(ok.calls[0][1].slice(0, 1), ["-ilc"]);
  assert.equal(await loginShellPath({ spawnProcess: fakeShell("", { fail: true }).spawnProcess }), "");
  assert.equal(await loginShellPath({ timeoutMs: 20, spawnProcess: fakeShell("", { hang: true }).spawnProcess }), "");
  assert.equal(await loginShellPath({ spawnProcess: fakeShell("sin marcas").spawnProcess }), "");
});
