/**
 * build.js — the public build: committed state in, static files out.
 *
 *   node app/public/build.js [--state <dir>] [--out <dir>]      (default out: public-dist)
 *
 * Output is plain HTML and CSS. There is no server code, no script and no API in it, so there is
 * nothing in the build that can start a run, register a stack or accept a key. The build reads the
 * state files and never writes to them.
 *
 * Pages: /  /dashboard  /receipts  /receipts/<id>  and a 404 page.
 *
 * With --vercel it also writes .vercel/output (Vercel Build Output API v3) with explicit routes, so the
 * host's behaviour is defined here and not by its defaults:
 *   1. GET/HEAD of a built page or asset   -> that file, 200 (clean URLs: /dashboard, /receipts/<id>)
 *   2. any other method on any path        -> 405 (Allow: GET, HEAD)
 *   3. anything else                       -> the 404 page with status 404
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadPublicData } from './data.js';
import { renderHome, renderDashboard, renderReceiptsIndex, renderReceipt, renderNotFound, renderPrivacy, PUBLIC_CSS } from './render.js';
import { renderRunPage, renderEditionPage } from './render-hosted.js';
import { renderRobots, renderSitemap, renderLlms } from './discover.js';
import { AGENT_SUITE_INDEX } from './agent-suite-index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
export const DEFAULT_STATE_DIR = path.join(ROOT, 'app', 'state');
export const DEFAULT_OUT_DIR = path.join(ROOT, 'public-dist');
const STYLE_FILE = path.join(ROOT, 'app', 'dashboard', 'style.css');
const PACKAGE_FILE = path.join(ROOT, 'package.json');

const inside = (parent, child) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * @returns {{ files: string[], data: ReturnType<typeof loadPublicData> }}
 */
export function build({ stateDir = DEFAULT_STATE_DIR, outDir = DEFAULT_OUT_DIR, packageFile = PACKAGE_FILE, styleFile = STYLE_FILE } = {}) {
  if (inside(stateDir, outDir)) throw new Error(`refusing to build into ${outDir}: it is inside the state directory ${stateDir}`);
  if (fs.existsSync(outDir)) {
    const entries = fs.readdirSync(outDir);
    if (entries.length && path.basename(path.resolve(outDir)) !== 'public-dist') {
      throw new Error(`refusing to build into ${outDir}: it is not empty and not named public-dist`);
    }
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  const data = loadPublicData({ stateDir, packageFile });
  const files = [];
  const write = (rel, text) => {
    const target = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    files.push(rel.split(path.sep).join('/'));
  };
  write('index.html', renderHome(data));
  write('dashboard.html', renderDashboard(data));
  write('receipts.html', renderReceiptsIndex(data));
  for (const r of data.receipts) write(path.join('receipts', `${r.id}.html`), renderReceipt(data, r));
  write('run.html', renderRunPage());
  write('privacy.html', renderPrivacy());
  // hosted editions: a separate dataset from the fixture (runs.json is never read or written here)
  const edDir = path.join(stateDir, 'hosted-editions');
  if (fs.existsSync(edDir)) {
    for (const f of fs.readdirSync(edDir).filter(n => /^[0-9]{4}-[0-9]{2}-[0-9]{2}[A-Za-z0-9-]*\.json$/.test(n)).sort()) {
      write(path.join('editions', f.replace(/\.json$/, '.html')), renderEditionPage(JSON.parse(fs.readFileSync(path.join(edDir, f), 'utf8'))));
    }
  }
  // agent discoverability (directive 2026-12-09): the pages written above at their clean URLs, plus the dynamic public
  // routes (the hosted runs index, the agent suite and the receipts that back its scoreboard)
  const pagePaths = files.filter(f => f.endsWith('.html')).map(f => (f === 'index.html' ? '/' : `/${f.slice(0, -'.html'.length)}`));
  const dynamicPaths = ['/hosted', '/agent-suite', ...AGENT_SUITE_INDEX.cells.map(c => `/receipts/${c.receiptId}`)];
  write('robots.txt', renderRobots());
  write('sitemap.xml', renderSitemap([...pagePaths, ...dynamicPaths]));
  write('llms.txt', renderLlms(data));
  write('404.html', renderNotFound(data));
  write('style.css', fs.readFileSync(styleFile, 'utf8'));
  write('public.css', PUBLIC_CSS);
  return { files, data };
}

export const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'];

/** The route table the host must follow. Exported so tests check exactly what is deployed. */
export function vercelConfig(files) {
  const overrides = {};
  for (const f of files) {
    if (!f.endsWith('.html') || f === 'index.html') continue;
    overrides[f] = { path: f.slice(0, -'.html'.length), contentType: 'text/html; charset=utf-8' };
  }
  return {
    version: 3,
    routes: [
      { src: '/(.*)', headers: SECURITY_HEADERS, continue: true },
      // the only write: POST /api/jobs (proxied to the job intake); job status is a read
      { src: '^/api/jobs$', methods: ['POST'], dest: '/api/proxy' },
      { src: '^/api/jobs/([A-Za-z0-9-]{8,64})$', methods: ['GET', 'HEAD'], dest: '/api/proxy?id=$1' },
      { src: '^/api/quota$', methods: ['GET', 'HEAD'], dest: '/api/proxy?quota=1' },
      { src: '^/api/models$', methods: ['GET', 'HEAD'], dest: '/api/proxy?models=1' },
      // a finished run's inline result for /run (read-only, rendered by the hosted function from the receipt)
      { src: '^/api/jobs/([A-Za-z0-9-]{8,64})/result$', methods: ['GET', 'HEAD'], dest: '/hosted?id=$1&format=result' },
      { src: '/(.*)', methods: WRITE_METHODS, status: 405, headers: { Allow: 'GET, HEAD' }, dest: '/405' },
      { src: '/(.*)\\.html', status: 404, dest: '/404' },
      { handle: 'filesystem' },
      // hosted receipts at the Phase 0 address (committed receipts are files and matched above), and their index
      { src: '^/receipts/([A-Za-z0-9-]{8,64})$', dest: '/hosted?id=$1' },
      { src: '^/hosted$', dest: '/hosted' },
      { src: '^/agent-suite$', dest: '/hosted?page=agent-suite' },   // the hosted agent suite, built from its receipts
      { src: '/(.*)', status: 404, dest: '/404' },
    ],
    overrides,
  };
}

/** Copy a finished build into .vercel/output (Build Output API v3). */
export function writeVercelOutput({ outDir, files, vercelDir }) {
  fs.rmSync(vercelDir, { recursive: true, force: true });
  const staticDir = path.join(vercelDir, 'static');
  for (const f of files) {
    const target = path.join(staticDir, f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(outDir, f), target);
  }
  // the 405 body (a page, so the route has a file to serve)
  fs.writeFileSync(path.join(staticDir, '405.html'), '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Method Not Allowed</title></head><body><p>Method Not Allowed. This site is read-only.</p></body></html>\n');
  // two functions: the job proxy and the hosted receipt renderer
  const fnDir = path.join(HERE, 'functions');
  const vc = { runtime: 'nodejs22.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false };
  const fn = (name, main, extra = []) => {
    const d = path.join(vercelDir, 'functions', `${name}.func`);
    fs.mkdirSync(d, { recursive: true });
    fs.copyFileSync(path.join(fnDir, main), path.join(d, 'index.mjs'));
    for (const f of extra) fs.copyFileSync(path.join(HERE, f), path.join(d, f));
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(path.join(d, '.vc-config.json'), JSON.stringify(vc, null, 2));
  };
  fn('api/proxy', 'proxy.mjs');
  fn('hosted', 'hosted.mjs', ['render-hosted.js', 'render.js', 'data.js', 'agent-suite-index.js']);
  const config = vercelConfig([...files, '405.html']);
  fs.writeFileSync(path.join(vercelDir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
  return config;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
  const { files, data } = build({ stateDir: path.resolve(arg('--state', DEFAULT_STATE_DIR)), outDir: path.resolve(arg('--out', DEFAULT_OUT_DIR)) });
  console.log(`public build: ${files.length} files, ${data.receipts.length} receipts -> ${arg('--out', DEFAULT_OUT_DIR)}`);
  if (process.argv.includes('--vercel')) {
    const vercelDir = path.join(ROOT, '.vercel', 'output');
    const config = writeVercelOutput({ outDir: path.resolve(arg('--out', DEFAULT_OUT_DIR)), files, vercelDir });
    console.log(`vercel output: ${vercelDir} (${config.routes.length} routes, ${Object.keys(config.overrides).length} clean-URL overrides)`);
  }
  for (const t of data.totals) console.log(`  ${t.label}: ${t.tokens.toLocaleString('en-US')} tokens over ${t.runs} runs`);
}
