import { readdir, readFile } from 'node:fs/promises';

const migrations = new URL('../server/migrations/', import.meta.url);
const filenames = (await readdir(migrations)).filter((filename) => filename.endsWith('.sql'));
const versions = new Map();

for (const filename of filenames) {
  const match = /^(\d{3})_([a-z0-9_]+)\.(up|down)\.sql$/.exec(filename);
  if (!match) throw new Error(`Invalid migration filename: ${filename}`);
  const [, version, label, direction] = match;
  const current = versions.get(version) ?? { label, directions: new Set() };
  if (current.label !== label || current.directions.has(direction)) throw new Error(`Duplicate migration version: ${version}`);
  current.directions.add(direction);
  versions.set(version, current);

  const sql = (await readFile(new URL(filename, migrations), 'utf8')).replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim();
  if (/\b(?:FOREIGN\s+KEY|REFERENCES|ON\s+DELETE\s+CASCADE)\b/i.test(sql)) throw new Error(`Foreign key in ${filename}`);
  if (/\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\b/i.test(sql)) {
    const onlineIndex = /^(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS|DROP\s+INDEX\s+CONCURRENTLY\s+IF\s+EXISTS)\b[^;]+;$/i;
    if (!onlineIndex.test(sql)) throw new Error(`Expected exactly one idempotent CONCURRENTLY statement in ${filename}`);
  }
}

if (versions.size === 0) throw new Error('No migrations found');
for (const [version, migration] of versions) {
  if (migration.directions.size !== 2) throw new Error(`Unpaired migration version: ${version}`);
}
console.log(`Validated ${versions.size} migration pairs`);
