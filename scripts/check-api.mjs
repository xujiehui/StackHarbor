import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';

const spec = await SwaggerParser.validate(fileURLToPath(new URL('../docs/openapi.yaml', import.meta.url)));
const goCodes = await readFile(new URL('../server/internal/dispatch/reason.go', import.meta.url), 'utf8');
const matchStringValues = (goType) => [...goCodes.matchAll(new RegExp(`\\s${goType}\\s*=\\s*"([a-z_]+)"`, 'g'))].map((match) => match[1]);

assert.deepEqual(spec.components.schemas.ReasonCode.enum.toSorted(), matchStringValues('ReasonCode').toSorted());
assert.deepEqual(spec.components.schemas.DispatchResult.properties.outcome.enum.toSorted(), matchStringValues('Outcome').toSorted());
console.log('OpenAPI matches the Go dispatch vocabulary.');
