import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ESLint } from 'eslint';

test('architecture gate rejects platform imports and API calls in stores', async () => {
  const eslint = new ESLint();
  const cases = [
    ['packages/views/src/example.ts', `import type { AppRouterInstance } from 'next/navigation'`, 'package-boundaries'],
    ['packages/ui/src/example.ts', `export * from '../../core/src/index'`, 'package-boundaries'],
    ['packages/core/src/example.store.ts', `fetch('/api/issues')`, 'no-api-in-zustand-store'],
    ['packages/views/src/example.ts', `import type { Issue } from '@multica/core'`, undefined],
  ];

  for (const [filePath, source, expectedRule] of cases) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(result.messages.map((message) => message.ruleId), expectedRule ? [`architecture/${expectedRule}`] : [], filePath);
  }
});
