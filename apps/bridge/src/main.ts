#!/usr/bin/env bun
/** The Patrol process. It does not install or replace launchd. */

import { main } from "@omnipatrol/host";

process.exit(await main(process.argv.slice(2)));
