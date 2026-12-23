'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const renderer = path.join(__dirname, '../src/renderer');
const output = path.join(renderer, 'generated');
fs.mkdirSync(output, { recursive: true });
execFileSync(process.execPath, [
  require.resolve('tailwindcss/lib/cli.js'), '--config', path.join(__dirname, 'tailwind.cjs'),
  '--input', path.join(__dirname, 'tailwind.css'), '--output', path.join(output, 'tailwind.css'), '--minify',
], { stdio: 'inherit' });
fs.copyFileSync(path.join(path.dirname(require.resolve('lucide')), '../umd/lucide.min.js'), path.join(output, 'lucide.min.js'));

const template = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const source = template.match(/<script type="text\/plain" id="nightshift-app-source">([\s\S]+?)<\/script>/);
if (!source) throw new Error('StackHarbor renderer script block is missing');
fs.writeFileSync(path.join(output, 'app.js'), source[1]);
