import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const buildDir = path.join(rootDir, 'build');

// Allowlist ONLY the public API base URL (never pass server-side env vars or secrets)
const rawPublicApiUrl = (
  process.env.PUBLIC_API_URL ||
  process.env.REACT_APP_API_URL ||
  '/api/v1'
).trim();

const isRelativePath = rawPublicApiUrl.startsWith('/');
const isHttpUrl = /^https?:\/\//i.test(rawPublicApiUrl);
if (!isRelativePath && !isHttpUrl) {
  throw new Error(
    `Invalid PUBLIC_API_URL / REACT_APP_API_URL '${rawPublicApiUrl}': expected relative path (/api/v1) or http(s):// URL.`
  );
}

const apiBase = rawPublicApiUrl.replace(/\/+$/, '') || '/api/v1';

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'index.tsx')],
  bundle: true,
  outfile: path.join(buildDir, 'bundle.js'),
  minify: true,
  sourcemap: false,
  platform: 'browser',
  target: 'es2020',
  define: {
    __AUDITTRAIL_API_BASE__: JSON.stringify(apiBase),
  },
});

const staleMap = path.join(buildDir, 'bundle.js.map');
if (fs.existsSync(staleMap)) {
  fs.unlinkSync(staleMap);
}

for (const asset of ['index.html', 'icon.svg', 'manifest.webmanifest', 'sw.js']) {
  const srcAsset = path.join(rootDir, 'public', asset);
  if (fs.existsSync(srcAsset)) {
    fs.copyFileSync(srcAsset, path.join(buildDir, asset));
  }
}

const stat = fs.statSync(path.join(buildDir, 'bundle.js'));
console.log(`Built bundle.js (${(stat.size / 1024).toFixed(1)}kb) with API_BASE=${apiBase}`);
