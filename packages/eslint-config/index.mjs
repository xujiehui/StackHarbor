import { resolve, relative, sep } from 'node:path';

const root = new URL('../../', import.meta.url);
const workspaceLayers = new Map([
  ['packages/core', []], ['packages/ui', []],
  ['packages/views', ['packages/core', 'packages/ui']],
  ['apps/web', ['packages/views']], ['apps/desktop', ['packages/views']],
]);

function workspacePath(path) {
  return path.split(sep).slice(0, 2).join('/');
}

function checkDependency(context, node) {
  const specifier = node?.value;
  if (typeof specifier !== 'string') return;
  const source = workspacePath(relative(decodeURIComponent(root.pathname), context.filename));
  if (!workspaceLayers.has(source)) return;
  const sharedName = /^@multica\/(core|ui|views|web|desktop)(?:\/|$)/.exec(specifier)?.[1];
  const destination = sharedName
    ? `${['web', 'desktop'].includes(sharedName) ? 'apps' : 'packages'}/${sharedName}`
    : specifier.startsWith('.')
      ? workspacePath(relative(decodeURIComponent(root.pathname), resolve(context.filename, '..', specifier)))
      : undefined;
  const crossLayer = destination && workspaceLayers.has(destination) && destination !== source;
  const platformImport = source.startsWith('packages/') && /^(?:next|react-router(?:-dom)?|electron)(?:\/|$)/.test(specifier);
  if (platformImport || (crossLayer && (!sharedName || !workspaceLayers.get(source).includes(destination)))) {
    context.report({ node, message: `Dependency ${specifier} is not permitted in ${source}.` });
  }
}

const architecture = {
  rules: {
    'package-boundaries': {
      create(context) {
        const visit = ({ source }) => checkDependency(context, source);
        return { ImportDeclaration: visit, ExportNamedDeclaration: visit, ExportAllDeclaration: visit, ImportExpression: visit };
      },
    },
    'no-api-in-zustand-store': {
      create(context) {
        const isStoreFile = /(?:[/\\]stores?[/\\]|[.-]store\.[cm]?[jt]sx?$)/.test(context.filename);
        const report = (node) => context.report({ node, message: 'Keep API access outside Zustand stores.' });
        const visitImport = ({ source }) => {
          if (isStoreFile && /(?:^|[/\\])(?:api|api-client|apiClient)(?:[./\\]|$)/.test(source?.value ?? '')) report(source);
        };
        return {
          ImportDeclaration: visitImport,
          ImportExpression: visitImport,
          CallExpression(node) {
            if (!isStoreFile) return;
            const { callee } = node;
            if (callee.name === 'fetch' || (callee.type === 'MemberExpression' && (
              callee.property.name === 'fetch' || /^(?:api|apiClient|axios)$/.test(callee.object.name ?? '')
            ))) report(node);
          },
        };
      },
    },
  },
};

export default [{
  files: ['{packages,apps}/**/*.{js,mjs,ts,tsx}'],
  plugins: { architecture },
  rules: { 'architecture/package-boundaries': 'error', 'architecture/no-api-in-zustand-store': 'error' },
}];
