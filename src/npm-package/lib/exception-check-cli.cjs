#!/usr/bin/env node
/**
 * #608: CLI bridge for githooks/lib/exception-validator.sh.
 * Checks whether an id names a registered, unexpired exception.
 * Exit 0 = valid, 1 = invalid/expired/missing. Never throws.
 */
'use strict';

const id = process.argv[2];
if (!id) process.exit(1);
try {
  const { loadExceptions, expiryReport } = require('./exceptions.js');
  const { exceptions, problems } = loadExceptions(process.cwd());
  if (problems.length) process.exit(1);
  const entry = exceptions.find((e) => e.id === id);
  if (!entry) process.exit(1);
  const { expired } = expiryReport(exceptions);
  if (expired.some((e) => e.id === id)) process.exit(1);
  process.exit(0);
} catch {
  process.exit(1);
}
