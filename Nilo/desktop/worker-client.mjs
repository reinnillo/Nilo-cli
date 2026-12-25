import { execFile, fork } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { t } from "../src/core/texts.mjs";
import { VERSION } from "../src/core/version.mjs";

const execute = promisify(execFile);

export async function globalNiloRoot() {
  const win = process.platform === "win32";
  const { stdout } = await execute(win ? (process.env.ComSpec ?? "cmd.exe") : "npm",
    win ? ["/d", "/s", "/c", "npm.cmd root --global"] : ["root", "--global"], { windowsHide: true });
  const root = await realpath(join(stdout.trim(), "nilo-cli"));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (manifest.name !== "nilo-cli" || manifest.version !== VERSION) throw new Error(t`Se necesita la instalación global de Nilo ${VERSION}`);
  return root;
}

/** Usa el Node instalado en el sistema: init registra su ejecutable en los hooks. */
export function createInstallWorker({ node = "node", packageRoot, workerPath = fileURLToPath(new URL("./worker.mjs", import.meta.url)) } = {}) {
  if (!packageRoot) throw new Error(t("No se encontró la instalación global de Nilo"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.NILO_INSTALL_PACKAGE_ROOT = packageRoot;
  const child = fork(workerPath, [], {
    execPath: node, env, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let serial = 0, ended = false, terminated = false;
  const pending = new Map();
  const fail = (error) => { ended = true; for (const { reject } of pending.values()) reject(error); pending.clear(); };
  child.on("error", fail);
  child.on("exit", (code) => fail(new Error(terminated ? t("Preparación cancelada") : t`La preparación terminó antes de completar la operación (${code})`)));
  child.on("message", (reply) => {
    const request = pending.get(reply?.id);
    if (!request) return;
    pending.delete(reply.id);
    if (reply.ok) request.resolve(reply.value); else request.reject(Object.assign(new Error(reply.error), { code: reply.code }));
  });
  return {
    request(method, input) {
      if (ended) return Promise.reject(new Error(t("El proceso de preparación no está disponible")));
      return new Promise((resolve, reject) => {
        const id = ++serial;
        pending.set(id, { resolve, reject });
        child.send({ id, method, input }, (error) => { if (error && pending.delete(id)) reject(error); });
      });
    },
    async close() {
      if (ended) return;
      await new Promise((resolve) => { child.once("exit", resolve); child.disconnect(); });
    },
    async terminate() {
      if (ended) return;
      await new Promise((resolve, reject) => {
        child.once("exit", resolve);
        terminated = true;
        if (!child.kill()) { terminated = false; child.off("exit", resolve); reject(new Error(t("No se pudo detener la preparación"))); }
      });
    },
  };
}
