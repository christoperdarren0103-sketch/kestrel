#!/usr/bin/env node
import { main } from '../src/cli.js';

try {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
} catch (err) {
  // Last-resort handler: main() reports expected errors itself.
  const message = err && err.stack ? err.stack : String(err);
  process.stderr.write(`kestrel: unexpected error\n${message}\n`);
  process.exitCode = 1;
}
