// Copies browser files that must be served as-is (web workers and the code they
// load) from node_modules into public/vendor. Runs before dev and build.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'public', 'vendor');
fs.mkdirSync(out, { recursive: true });

const files = [
  ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs'], // PDF.js worker
  ['node_modules/kokoro-js/dist/kokoro.web.js', 'kokoro.web.js'],             // natural voice engine
];
for (const [from, to] of files) {
  fs.copyFileSync(path.join(root, from), path.join(out, to));
}
console.log(`copied ${files.length} vendor files to public/vendor`);
