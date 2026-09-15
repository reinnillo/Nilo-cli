#!/usr/bin/env node

import { runCli } from "#cli/cli";

runCli(process.argv.slice(2)).catch((error) => {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
