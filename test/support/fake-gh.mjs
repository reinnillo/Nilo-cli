#!/usr/bin/env node
// `gh` falso para las pruebas de identidad Git. Se usa con NILO_GH_PATH (o
// desde un envoltorio en PATH). `auth token --user LOGIN` responde el token de
// FAKE_GH_TOKENS sólo si ese login tiene sesión, como el real; cada llamada
// queda en FAKE_GH_LOG con el GH_TOKEN que recibió, para comprobar qué cuenta
// usó quien lo llamó. Sin argumentos no hace nada: `node --test` también lo carga.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG && args.length) {
  appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args, gh_token: process.env.GH_TOKEN ?? null })}\n`);
}
const tokens = JSON.parse(process.env.FAKE_GH_TOKENS ?? "{}");
if (args[0] === "auth" && args[1] === "token") {
  const user = args[args.indexOf("--user") + 1];
  if (tokens[user]) { process.stdout.write(`${tokens[user]}\n`); process.exit(0); }
  process.stderr.write(`no oauth token found for ${user}\n`);
  process.exit(1);
}
if (args[0] === "issue" && args[1] === "create") process.stdout.write("https://github.com/reinnillo-labs/HARNESS/issues/1\n");
process.exit(0);
