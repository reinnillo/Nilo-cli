import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = process.env.NILO_INSTALL_PACKAGE_ROOT;
if (!packageRoot) throw new Error("Falta la instalación global de Nilo");
const { createGuidedInstall } = await import(pathToFileURL(join(packageRoot, "src", "install", "guided.mjs")).href);

const flow = createGuidedInstall();
process.on("message", async ({ id, method, input }) => {
  try {
    if (!["preview", "confirm", "cancel"].includes(method)) throw new Error("Operación desconocida");
    const value = await flow[method](input);
    process.send?.({ id, ok: true, value: value ?? null });
  } catch (error) {
    process.send?.({ id, ok: false, error: error.message, code: error.code ?? null });
  }
});
