import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkCliCommand, usageEntries } from "#cli/cli";

/**
 * La ayuda y el parser son dos listas de flags (5.18.0, L1).
 *
 * `usageContracts` lee de la ayuda qué flags existen y cuáles son obligatorios;
 * `parseArgs` decide cuáles acepta, rama a rama. Nada las contrastaba, y #32 fue
 * justo eso: `--diff-project` estaba documentado y `parseArgs` lo rechazaba.
 * Aquí se comprueban en los dos sentidos: cada flag de cada uso lo acepta el
 * parser, y cada rama del parser es un flag de algún uso o de la lista de abajo,
 * que dice por qué no lo es.
 */

const NOT_IN_USAGE = Object.freeze({
  "--help": "global: cualquier comando imprime la ayuda",
  "--json-errors": "global: cambia el formato de los errores, documentado en la sección de errores",
  "--activate": "retirado: knowledge:import lo rechaza con el motivo y remite a knowledge:propose",
  "--renew-claim": "retirado en 8.0.0 sin efecto: el hook de contexto de 7.x lo pasa en cada turno hasta que upgrade lo resincroniza",
  "--human-gate": "retirado en 8.0.0: el parser lo rechaza y nombra human-gate:add",
  "--without-runner": "retirado en 8.0.0: el parser lo rechaza y nombra el carril de host del contrato de la unit",
  "--network-allow": "nombre anterior de --network-allowlist, que es el documentado",
  "--repo": "no lo usa ningún comando; quitarlo cambia la CLI publicada y lo decide el propietario",
});

async function parserFlags() {
  const source = await readFile(new URL("../src/cli/cli.mjs", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("function parseArgs("), source.indexOf("function usageEntries("));
  const booleans = source.slice(source.indexOf("const BOOLEAN_FLAGS"), source.indexOf("});", source.indexOf("const BOOLEAN_FLAGS")));
  return new Set([...[...body.matchAll(/arg === "(--[a-z0-9-]+)"/g)].map((match) => match[1]),
    ...[...booleans.matchAll(/"(--[a-z0-9-]+)"/g)].map((match) => match[1])]);
}

test("cada flag de cada uso de la ayuda lo acepta el parser (#32)", () => {
  const rejected = [];
  for (const { name, syntax } of usageEntries()) {
    const tokens = syntax.replace(/[[\]()]/g, " ").split(/\s+/).filter(Boolean);
    tokens.forEach((token, index) => {
      if (!/^--[a-z0-9-]+$/.test(token)) return;
      const value = tokens[index + 1] && !tokens[index + 1].startsWith("--") ? ["VALOR"] : [];
      const unknown = checkCliCommand(["nilo", name, token, ...value].join(" ")).errors
        .filter((error) => error === `Argumento desconocido: ${token}`);
      if (unknown.length) rejected.push(`${name} ${token}`);
    });
  }
  assert.deepEqual(rejected, [], "la ayuda documenta flags que el parser rechaza");
});

test("cada flag que acepta el parser está en algún uso de la ayuda o en la lista con su motivo", async () => {
  const documented = new Set(usageEntries().flatMap(({ syntax }) => [...syntax.matchAll(/--[a-z0-9-]+/g)].map((match) => match[0])));
  const parsed = await parserFlags();
  const undocumented = [...parsed].filter((flag) => !documented.has(flag) && !Object.hasOwn(NOT_IN_USAGE, flag)).sort();
  assert.deepEqual(undocumented, [], "el parser acepta flags que ninguna línea de uso documenta");
  const stale = Object.keys(NOT_IN_USAGE).filter((flag) => !parsed.has(flag) || documented.has(flag));
  assert.deepEqual(stale, [], "la lista de excepciones nombra flags que ya no lo son");
});

test("la sintaxis de un comando sigue en sus líneas de continuación, y la prosa no cuenta", () => {
  const syntax = (name) => usageEntries().filter((entry) => entry.name === name).map((entry) => entry.syntax).join(" | ");
  assert.match(syntax("execution:approve"), /--apply/, "--apply está en la segunda línea de execution:approve");
  assert.match(syntax("execution:plan"), /--network-allowlist postgres:5432/);
  assert.match(syntax("delegation:add"), /--skill-decision none\|use\|request --skill-reason TEXT/);
  assert.doesNotMatch(syntax("delegation:add"), /debe coincidir/, "la frase que empieza por --model es prosa");
  assert.equal(checkCliCommand("nilo execution:approve --proposal PATH").ok, false, "sin --apply falta un obligatorio");
  assert.equal(checkCliCommand("nilo execution:plan --work-item-id U --command X --claim-id C --owner O --network-allowlist postgres:5432").ok, true);
});
