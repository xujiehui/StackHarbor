'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Import the supplied design's existing artwork; never make runtime builds depend on it.
const referenceFilename = process.argv[2];
if (!referenceFilename) throw new Error('Usage: node build/import-ui-reference.cjs <reference.html>');
const referenceHtml = fs.readFileSync(referenceFilename, 'utf8');
const artworkMatch = referenceHtml.match(/\.art\{background-image:url\(data:image\/png;base64,([A-Za-z0-9+/=]+)\)/);
if (!artworkMatch) throw new Error('The reference does not contain the expected harbor artwork.');
const artwork = Buffer.from(artworkMatch[1], 'base64');
if (artwork.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid PNG artwork.');
const assetDirectory = path.join(__dirname, '../src/renderer/assets');
fs.mkdirSync(assetDirectory, { recursive: true });
fs.writeFileSync(path.join(assetDirectory, 'harbor-art.png'), artwork);
console.log(`Imported original harbor artwork (${artwork.length} bytes).`);
