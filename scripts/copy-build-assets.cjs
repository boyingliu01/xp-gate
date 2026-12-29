#!/usr/bin/env node
'use strict';

/** Copy runtime JSON assets tsc does not emit (principles default rules). */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src', 'principles', 'default-rules.json');
for (const rel of [path.join('dist', 'principles'), path.join('dist', 'npm-package', 'principles')]) {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(src, path.join(dir, 'default-rules.json'));
  console.log(`[build] copied ${path.join(rel, 'default-rules.json')}`);
}
