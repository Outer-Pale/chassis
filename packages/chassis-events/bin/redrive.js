#!/usr/bin/env node
import { redriveCli } from "../dist/consumer/redrive-cli.js";

process.exitCode = await redriveCli(process.argv.slice(2));
