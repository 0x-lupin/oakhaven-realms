import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
});

/**
 * Zero-dependency static ES module & asset HTTP handler.
 * Exposes `/client` (at root `/`), `/shared/`, `/assets/`, `/api/models`, and `/api/health`.
 */
export function createStaticHandler({
  getStatus = () => ({ ok: true }),
  httpBridge = null,
} = {}) {
  const clientDir = path.join(PROJECT_ROOT, 'client');
  const sharedDir = path.join(PROJECT_ROOT, 'shared');
  const assetsDir = path.join(PROJECT_ROOT, 'assets');
  const modelsDir = path.join(assetsDir, 'models');

  return async function handleHttpRequest(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      if (httpBridge && (pathname === '/api/rpc' || pathname.endsWith('/api/rpc'))) {
        await httpBridge.handleHttpRpc(req, res, url);
        return;
      }

      if (pathname === '/api/firebase-config' || pathname.endsWith('/api/firebase-config')) {
        try {
          const cfgPath = path.join(PROJECT_ROOT, 'firebase-applet-config.json');
          const cfgBody = await readFile(cfgPath, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.end(cfgBody);
        } catch {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Firebase config not configured' }));
        }
        return;
      }

      if (pathname === '/api/health' || pathname.endsWith('/api/health')) {
        const body = JSON.stringify({ status: 'ok', ...getStatus() });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (pathname === '/api/models' || pathname.endsWith('/api/models')) {
        let glbIds = [];
        try {
          const files = await readdir(modelsDir);
          glbIds = files
            .filter((f) => f.toLowerCase().endsWith('.glb'))
            .map((f) => f.slice(0, -4));
        } catch {
          glbIds = [];
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ models: glbIds }));
        return;
      }

      let baseDir = clientDir;
      let relPath = pathname;

      const sharedIdx = pathname.indexOf('/shared/');
      const assetsIdx = pathname.indexOf('/assets/');
      const clientIdx = pathname.indexOf('/client/');

      if (pathname === '/' || pathname === '/index.html' || pathname.endsWith('/')) {
        baseDir = clientDir;
        relPath = 'index.html';
      } else if (pathname === '/favicon.ico' || pathname.endsWith('/favicon.ico')) {
        res.writeHead(204);
        res.end();
        return;
      } else if (sharedIdx !== -1) {
        baseDir = sharedDir;
        relPath = pathname.slice(sharedIdx + '/shared/'.length);
      } else if (assetsIdx !== -1) {
        baseDir = assetsDir;
        relPath = pathname.slice(assetsIdx + '/assets/'.length);
      } else if (clientIdx !== -1) {
        baseDir = clientDir;
        relPath = pathname.slice(clientIdx + '/client/'.length);
      } else {
        baseDir = clientDir;
        relPath = pathname.replace(/^\/+/, '');
      }

      const resolved = path.resolve(baseDir, relPath);
      if (!resolved.startsWith(baseDir + path.sep) && resolved !== path.join(clientDir, 'index.html')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const info = await stat(resolved);
      if (!info.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(resolved).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = await readFile(resolved);
      const cacheHeader = resolved.includes('/vendor/')
        ? 'public, max-age=86400'
        : 'no-cache';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': cacheHeader,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(content);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  };
}
