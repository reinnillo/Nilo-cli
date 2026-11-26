import assert from "node:assert/strict";
import test from "node:test";
import { compareReleases, releaseAtLeast } from "#core/release-order";

const at = (version) => ({ version });

test("dos releases iguales se comparan como la misma", () => {
  assert.equal(compareReleases(at("22.8.0"), at("22.8.0")), 0);
  assert.equal(releaseAtLeast(at("10.1.0"), at("10.1.0")), true);
});

test("una release va antes, después o en el mismo sitio, comparada por partes y no como texto", () => {
  for (const [earlier, later] of [["10.0.9", "10.1.0"], ["9.9.9", "10.1.0"], ["10.1.0", "10.10.0"], ["10.1.0", "11.0.0"], ["22.7.0", "22.8.0"]]) {
    assert.ok(compareReleases(at(earlier), at(later)) < 0, `${earlier} < ${later}`);
    assert.ok(compareReleases(at(later), at(earlier)) > 0, `${later} > ${earlier}`);
    assert.equal(releaseAtLeast(at(later), at(earlier)), true);
    assert.equal(releaseAtLeast(at(earlier), at(later)), false);
  }
});

test("una versión ilegible no alcanza ningún mínimo y va antes que cualquier legible", () => {
  for (const version of [null, undefined, "x", "1.2", ""]) {
    assert.equal(releaseAtLeast(at(version), at("0.0.0")), false, String(version));
    assert.ok(compareReleases(at(version), at("0.0.0")) < 0, String(version));
  }
  assert.equal(compareReleases(at("x"), at(null)), 0);
  assert.throws(() => releaseAtLeast(at("1.0.0"), at("x")), /RELEASE-ORDER-MINIMUM/);
});
