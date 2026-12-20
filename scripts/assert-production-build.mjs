import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const forbidden = [
  path.join(root, 'dist', 'test'),
  path.join(root, 'dist', 'src', 'desktop', 'native-first-thread-start-harness.js'),
  path.join(root, 'dist', 'src', 'desktop', 'native-first-turn-dispatch-harness.js'),
];
if (forbidden.some(file => existsSync(file))) {
  throw new Error('Production build contains test-only native RPC harness output');
}

// Both npm run build and release preparation call this after tsc. Inspect
// generated output, including maps, without printing any matched payload.
const probe = /\bVKOC[-_][a-z0-9_-]+|\bVKODEX_(?:QA|SMOKE|TEST)_|\[(?:debug|отладка)\]|(?:^|[^\p{L}])пилот(?:а|е)?(?!\p{L})/iu;
const tracing = /\bconsole\s*\.\s*(?:log|debug|trace)\s*\(/u;
function inspect(directory) {
  if (!lstatSync(directory).isDirectory()) throw new Error('Unexpected production build directory');
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { inspect(file); continue; }
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (!entry.isFile()) throw new Error('Unexpected build entry: ' + relative);
    if (!/\.(?:[cm]?js|map|json)$/iu.test(entry.name)) continue;
    const text = readFileSync(file, 'utf8');
    if (probe.test(text) || (/^dist\/src\/(?:opencode|bridge)\//u.test(relative) && tracing.test(text)))
      throw new Error('Production build contains diagnostic output: ' + relative);
  }
}
inspect(path.join(root, 'dist'));
