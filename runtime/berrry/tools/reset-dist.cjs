#!/usr/bin/env node
'use strict';
// The generated bundle is the only tree this build replaces. Refuse a caller-
// supplied destination or a redirected runtime directory before removing it.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..', '..');
const runtime = path.join(root, 'runtime');
const expected = path.join(runtime, 'dist');
const requested = path.resolve(process.argv[2] || '');
if (requested !== expected || !fs.existsSync(runtime)
    || fs.realpathSync(runtime) !== runtime) {
  throw new Error(`reset-dist: destination must be the owned ${expected}`);
}
if (fs.existsSync(expected)) {
  if (fs.lstatSync(expected).isSymbolicLink()) {
    throw new Error('reset-dist: runtime/dist is a link; preserve it and remove it manually');
  }
  fs.rmSync(expected, { recursive: true, force: true });
}
fs.mkdirSync(expected, { recursive: true });
