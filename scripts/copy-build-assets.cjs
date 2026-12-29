#!/usr/bin/env node
'use strict';

/** Copy runtime JSON assets tsc does not emit (principles default rules). */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'src', 'principles', 'default-rules.json');
const destDir = path.join(root, 'dist', 'principles');
const dest = path.join(destDir, 'default-rules.json');
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log(`[build] copied ${path.relative(root, dest)}`);
