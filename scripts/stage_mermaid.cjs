// Stage the lockfile-pinned standalone browser build for GitHub Pages.
'use strict';
const {copyFileSync, readFileSync} = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'node_modules', 'mermaid');
const vendor = path.join(root, 'dashboard', 'vendor');
const metadata = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
const pinned = require('../package.json').devDependencies.mermaid;
if (metadata.version !== pinned) throw new Error('Mermaid version mismatch; run npm ci --include=dev.');
copyFileSync(path.join(dir, 'dist', 'mermaid.min.js'), path.join(vendor, `mermaid-${pinned}.min.js`));
copyFileSync(path.join(dir, 'LICENSE'), path.join(vendor, 'MERMAID-LICENSE'));
console.log(`Mermaid ${pinned} browser assets staged.`);
