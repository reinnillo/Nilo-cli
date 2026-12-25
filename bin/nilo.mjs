#!/usr/bin/env node

import { reportCliError } from "#cli/errors";
import { runCli } from "#cli/cli";

const args = process.argv.slice(2);
runCli(args).catch((error) => reportCliError(error, args));
