import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = process.env.NILO_INSTALL_PACKAGE_ROOT;
if (!packageRoot) throw new Error("NILO_INSTALL_PACKAGE_ROOT");
const { createGuidedInstall } = await import(pathToFileURL(join(packageRoot, "src", "install", "guided.mjs")).href);
const { t } = await import(pathToFileURL(join(packageRoot, "src", "core", "texts.mjs")).href);

const flow = createGuidedInstall();
process.on("message", async ({ id, method, input }) => {
  try {
    if (!["preview", "confirm", "cancel"].includes(method)) throw new Error(t("Operación desconocida"));
    const value = await flow[method](input);
    process.send?.({ id, ok: true, value: value ?? null });
  } catch (error) {
    process.send?.({ id, ok: false, error: error.message, code: error.code ?? null });
  }
});
