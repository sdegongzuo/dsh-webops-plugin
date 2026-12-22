#!/usr/bin/env node
import { main } from '../peripheral/lib/cli.js'
const code = await main(process.argv.slice(2))
process.exitCode = code
