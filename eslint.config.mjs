import typescript from 'typescript-eslint';
import architecture from '@multica/eslint-config';

export default [
  { ignores: ['**/node_modules/**', '**/dist/**'] },
  { files: ['**/*.{ts,tsx}'], languageOptions: { parser: typescript.parser } },
  ...architecture,
];
