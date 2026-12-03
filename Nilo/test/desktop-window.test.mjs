import test from "node:test";
import assert from "node:assert/strict";
import { installerWindowSize } from "../desktop/window-size.mjs";

test("el instalador cabe en el área disponible de la pantalla", () => {
  for (const workAreaSize of [{ width: 1280, height: 720 }, { width: 800, height: 600 }, { width: 2560, height: 1440 }]) {
    const size = installerWindowSize(workAreaSize);
    assert.ok(size.width <= workAreaSize.width);
    assert.ok(size.height <= workAreaSize.height);
    assert.ok(size.minWidth <= size.width);
    assert.ok(size.minHeight <= size.height);
  }
});
