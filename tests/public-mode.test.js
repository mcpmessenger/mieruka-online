/**
 * public-mode.test.js — the public build is read-only by construction.
 *
 * It is static files built from committed state. These tests prove: the pages read their numbers
 * from the data, nothing in the build can start a run / register a stack / accept a key, every
 * receipt has a working page, the state files are never written, and the copy stays neutral.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import { fileURLToPath } from 'url';
import { build, vercelConfig, writeVercelOutput } from '../app/public/build.js';
import { createPublicServer } from '../app/public/serve.js';
import { loadPublicData } from '../app/public/data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'app', 'state');
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => (d.isDirectory() ? walk(path.join(dir, d.name)).map(f => path.join(d.name, f)) : [d.name]));
const visibleText = html => html.replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');

// A committed-state build, once. runs.json is hashed before and after.
const RUNS_BEFORE = sha(path.join(STATE, 'runs.json'));
let out; let result;
beforeAll(() => {
  out = path.join(tmp('mieruka-public-'), 'public-dist');
  result = build({ stateDir: STATE, outDir: out });
});

describe('headline numbers come from the committed data', () => {
  test('home shows the committed totals', () => {
    const home = read(out, 'index.html');
    const expected = {};
    const doc = JSON.parse(fs.readFileSync(path.join(STATE, 'runs.json'), 'utf8'));
    for (const run of doc.runs) for (const r of run.results) expected[r.stack] = (expected[r.stack] ?? 0) + r.tokensTotal;
    expect(expected).toEqual({ glazyr: 52790, playwright: 312403, cdp: 3885586 });
    expect(home).toContain('Glazyr MCP');
    for (const n of ['52,790', '312,403', '3,885,586']) expect(home).toContain(n);
  });
  test('the S4 row is laid out like every other row', () => {
    const home = read(out, 'index.html');
    const rows = home.split('<tr>').map(r => r.split('</tr>')[0]).filter(r => /S[1-4]: /.test(r));
    expect(rows).toHaveLength(4);
    const shape = r => r.replace(/ class="[^"]*"/g, '').replace(/>[^<]+</g, '><');
    for (const r of rows) expect(shape(r).replace(/\/receipts\/[^"]+/g, 'x')).toBe(shape(rows[0]).replace(/\/receipts\/[^"]+/g, 'x'));
  });
  test('a different data set produces different numbers: nothing is typed into a template', () => {
    const state = tmp('mieruka-state-');
    const mk = (stack, total) => ({ stack, tokensIn: 1, tokensOut: total - 1, tokensTotal: total, actions: [], success: true, latencyMs: 7, scenarioId: 's1' });
    const results = [mk('glazyr', 1111), mk('playwright', 2222), mk('cdp', 3333)];
    fs.writeFileSync(path.join(state, 'runs.json'), JSON.stringify({ runs: [{ runId: 'fixture-1', scenarioId: 's1', model: 'm', startedAt: '2026-01-01T00:00:00.000Z', results,
      receipt: { runId: 'fixture-1', scenarioId: 's1', model: 'm', generatedAt: '2026-01-01T00:00:01.000Z', winner: 'glazyr', stacks: results.map(r => ({ stack: r.stack, tokensTotal: r.tokensTotal, tokensPerCorrectTask: r.tokensTotal, estimatedCostUSD: 0.1, latencyMs: 7, success: true, additionalTasks: null, savingsSummary: null })) } }] }));
    const o = path.join(tmp('mieruka-out-'), 'public-dist');
    build({ stateDir: state, outDir: o });
    const home = read(o, 'index.html');
    for (const n of ['1,111', '2,222', '3,333']) expect(home).toContain(n);
    for (const n of ['52,790', '312,403', '3,885,586']) expect(home).not.toContain(n);
    expect(fs.existsSync(path.join(o, 'receipts', 'fixture-1.html'))).toBe(true);
  });
  test('the page sources contain none of the committed figures', () => {
    for (const f of ['render.js', 'build.js', 'data.js', 'serve.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'app', 'public', f), 'utf8');
      for (const n of ['52,790', '52790', '312,403', '312403', '3,885,586', '3885586']) expect(src).not.toContain(n);
    }
  });
  test('Glazyr MCP is presented as the featured built-in stack', () => {
    expect(read(out, 'index.html')).toMatch(/Glazyr MCP is the featured built-in stack/);
  });
});

describe('dashboard', () => {
  test('has the core table, the resume proof with its disclosures, and the expansion section', () => {
    const d = read(out, 'dashboard.html');
    expect(d).toContain('Core results');
    expect(d).toContain('Trace resume proof');
    expect(d).toContain('Disclosures');
    expect(d).toMatch(/Runs marked invalid/);
    expect(d).toMatch(/Criterion 6 depends on kill timing/);
    expect(d).toContain('Expansion baselines');
    expect(d).toContain('AX Tree');
    expect(d).not.toContain('AX Tree (raw CDP)');   // display label; the registry's stored name is unchanged
  });
  test('the expansion table lists every committed expansion run with its perception format', () => {
    const d = read(out, 'dashboard.html');
    const doc = JSON.parse(fs.readFileSync(path.join(STATE, 'expansion-runs.json'), 'utf8'));
    for (const r of doc.runs) expect(d).toContain(`/receipts/${r.receiptId}`);
    const stamped = doc.runs.map(r => r.receipt?.stacks?.[0]?.perceptionFormat).filter(Boolean);
    for (const f of new Set(stamped)) expect(d).toContain(`<code>${f}</code>`);
    expect(d).toContain('not stamped (before v3)');
  });
  test('the resume table lists every recorded pass, none dropped', () => {
    const summary = JSON.parse(fs.readFileSync(path.join(STATE, 'resume-01-summary.json'), 'utf8'));
    const d = read(out, 'dashboard.html');
    for (const r of summary.runs) expect(d).toContain(r.runId);
    for (const r of summary.runs.filter(x => x.invalid)) expect(d).toContain('INVALID');
    expect(d).toContain(`${summary.runs.length.toLocaleString('en-US')} validation passes are recorded`);
  });
});

describe('receipts', () => {
  test('the index links every stored receipt, each link resolves, and the page shows that receipt', () => {
    const index = read(out, 'receipts.html');
    const data = loadPublicData({ stateDir: STATE });
    expect(data.receipts.length).toBeGreaterThan(0);
    for (const r of data.receipts) {
      expect(index).toContain(`href="/receipts/${r.id}"`);
      const file = path.join(out, 'receipts', `${r.id}.html`);
      expect(fs.existsSync(file)).toBe(true);
      const page = fs.readFileSync(file, 'utf8');
      expect(page).toContain(r.id);
      for (const s of r.receipt.stacks) if (s.status !== 'INVALID') expect(page).toContain(s.tokensTotal.toLocaleString('en-US'));
      // the full stored receipt is on the page (JSON, HTML-escaped)
      const esc = JSON.stringify(r.receipt, null, 2).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      expect(page).toContain(esc);
    }
    const links = [...index.matchAll(/href="\/receipts\/([^"]+)"/g)].map(m => m[1]);
    expect(links.sort()).toEqual(data.receipts.map(r => r.id).sort());
  });
  test('receipt ids that are unsafe in a URL or duplicated are refused at build time', () => {
    const state = tmp('mieruka-state-');
    const run = id => ({ runId: id, scenarioId: 's1', model: 'm', startedAt: '2026-01-01T00:00:00Z', results: [], receipt: { stacks: [], winner: 'none' } });
    fs.writeFileSync(path.join(state, 'runs.json'), JSON.stringify({ runs: [run('../escape')] }));
    expect(() => loadPublicData({ stateDir: state })).toThrow(/not safe/);
    fs.writeFileSync(path.join(state, 'runs.json'), JSON.stringify({ runs: [run('same'), run('same')] }));
    expect(() => loadPublicData({ stateDir: state })).toThrow(/twice/);
  });
});

describe('no run capability exists in the public build', () => {
  test('the output is static HTML and CSS only', () => {
    const files = walk(out);
    // static HTML and CSS only, plus exactly the three plain-text discovery files at the root (directive 2026-12-09)
    const DISCOVERY = ['robots.txt', 'sitemap.xml', 'llms.txt'];
    for (const f of files) if (!DISCOVERY.includes(f)) expect(['.html', '.css']).toContain(path.extname(f));
    for (const f of DISCOVERY) expect(files).toContain(f);
    expect(files.some(f => /(^|[\\/])api([\\/]|$)/.test(f))).toBe(false);
  });
  test('only the Run a task page takes input; no other page has a form, a script or an API reference', () => {
    for (const f of walk(out).filter(x => x.endsWith('.html') && x !== 'run.html')) {
      const html = fs.readFileSync(path.join(out, f), 'utf8');
      expect(html).not.toMatch(/<form|<script|<input|<button|<textarea|<select/i);
      expect(html).not.toMatch(/\/api\/|fetch\(|XMLHttpRequest|api[_-]?key|authorization/i);
    }
  });
  test('the Run a task page posts only to /api/jobs and takes the key as a password field it clears', () => {
    const html = read(out, 'run.html');
    expect((html.match(/<form/g) || []).length).toBe(1);
    expect((html.match(/<script/g) || []).length).toBe(1);
    const apiRefs = [...html.matchAll(/['"](\/api\/[^'"]*)['"]/g)].map(m => m[1]);
    expect([...new Set(apiRefs)].sort()).toEqual(['/api/jobs', '/api/jobs/', '/api/models', '/api/quota']);     // POST /api/jobs; GET /api/jobs/<id> for status; GET /api/quota for runs left
    expect([...html.matchAll(/fetch\('([^']+)'[^)]*method: 'POST'/g)].map(m => m[1])).toEqual(['/api/jobs']);
    expect(html).toMatch(/id="key" type="password"/);
    expect(html).toMatch(/\$\('key'\)\.value = ''/);
    // the page remembers the visitor's form and own receipt links in localStorage, never the key
    expect(html).not.toMatch(/sessionStorage|document\.cookie/);
    expect([...html.matchAll(/localStorage\.(\w+)\(/g)].map(m => m[1]).sort()).toEqual(['getItem', 'setItem']);
    expect(html).toMatch(/localStorage\.setItem\(STORE, JSON\.stringify\(\{ form: state\.form, submissions: state\.submissions\.slice\(0, 10\) \}\)\)/);
    expect(html).toMatch(/FIELDS = \['url', 'goal', 'etext', 'eurl', 'provider', 'model'\]/);   // no 'key' among the stored fields
  });
  test('the public modules import no server, process or network code and never write state', () => {
    for (const f of ['data.js', 'render.js', 'serve.js', 'build.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'app', 'public', f), 'utf8');
      expect(src).not.toMatch(/from 'express'|child_process|api-stacks|registry-run|harness\//);
    }
    for (const f of ['data.js', 'render.js', 'serve.js']) {
      expect(fs.readFileSync(path.join(ROOT, 'app', 'public', f), 'utf8')).not.toMatch(/writeFile|appendFile|rmSync|unlink|rename|mkdirSync/);
    }
  });
  test('vercel.json only names the build; the route table comes from the build output', () => {
    const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    expect(v.buildCommand).toBe('node app/public/build.js --vercel');
    for (const k of ['functions', 'routes', 'rewrites', 'redirects', 'crons', 'outputDirectory']) expect(v).not.toHaveProperty(k);
    expect(fs.existsSync(path.join(ROOT, 'api'))).toBe(false);
  });
  test('deployed route table: POST /api/jobs is the only write; other write methods 405; files; hosted receipts; 404', () => {
    const { routes, overrides } = vercelConfig(result.files);
    const post = routes.findIndex(r => r.dest === '/api/proxy');
    const status = routes.findIndex(r => r.dest === '/api/proxy?id=$1');
    const methodRoute = routes.findIndex(r => r.status === 405);
    const fsRoute = routes.findIndex(r => r.handle === 'filesystem');
    expect(routes[post]).toEqual({ src: '^/api/jobs$', methods: ['POST'], dest: '/api/proxy' });
    expect(routes[status].methods).toEqual(['GET', 'HEAD']);
    expect(post).toBeLessThan(methodRoute);
    expect(status).toBeLessThan(methodRoute);
    expect(routes[methodRoute]).toMatchObject({ src: '/(.*)', status: 405 });
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(routes[methodRoute].methods).toContain(m);
    expect(routes[methodRoute].methods).not.toContain('GET');
    // every route with a method list is either a GET/HEAD read or the one POST /api/jobs
    for (const r of routes.filter(x => x.methods && x.status !== 405)) expect(r.methods.every(m => ['GET', 'HEAD'].includes(m)) || r.dest === '/api/proxy').toBe(true);
    const hosted = routes.findIndex(r => r.dest === '/hosted?id=$1');
    expect(hosted).toBeGreaterThan(fsRoute);                     // committed receipts (files) win
    expect(routes.at(-1)).toEqual({ src: '/(.*)', status: 404, dest: '/404' });
    expect(routes.some(r => r.dest && /^https?:/.test(r.dest))).toBe(false);
    expect(overrides['dashboard.html']).toEqual({ path: 'dashboard', contentType: 'text/html; charset=utf-8' });
    for (const f of result.files.filter(x => x.startsWith('receipts/'))) expect(overrides[f].path).toBe(f.slice(0, -5));
  });
  test('the .vercel/output directory holds static files, the route config and exactly two functions', () => {
    const dir = path.join(tmp('mieruka-vercel-'), 'output');
    writeVercelOutput({ outDir: out, files: result.files, vercelDir: dir });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).version).toBe(3);
    // walk() gives paths relative to static/: the three discovery files sit at its root, as bare names
    for (const f of walk(path.join(dir, 'static'))) if (!['robots.txt', 'sitemap.xml', 'llms.txt'].includes(f)) expect(['.html', '.css']).toContain(path.extname(f));
    const fns = walk(path.join(dir, 'functions')).map(f => f.split(path.sep)).filter(p => p.at(-1) === '.vc-config.json').map(p => p.slice(0, -1).join('/'));
    expect(fns.sort()).toEqual(['api/proxy.func', 'hosted.func']);
    const proxy = fs.readFileSync(path.join(dir, 'functions', 'api', 'proxy.func', 'index.mjs'), 'utf8');
    expect([...proxy.matchAll(/fetch\(`\$\{API\}(\/[^`]*)`/g)].map(m => m[1])).toEqual(['/jobs', '/models', '/quota', '/jobs/${id}']);   // POST jobs; GET the visitor's runs left; GET a job's status
    expect(proxy).not.toMatch(/console\.log|writeFile/);
    const hosted = fs.readFileSync(path.join(dir, 'functions', 'hosted.func', 'index.mjs'), 'utf8');
    expect(hosted).toMatch(/req\.method !== 'GET' && req\.method !== 'HEAD'/);
    expect(hosted).not.toMatch(/method: 'POST'|writeFile/);
  });
  test('the build refuses to write into the state directory or a non-empty foreign directory', () => {
    expect(() => build({ stateDir: STATE, outDir: path.join(STATE, 'out') })).toThrow(/inside the state directory/);
    const foreign = tmp('mieruka-foreign-');
    fs.writeFileSync(path.join(foreign, 'keep.txt'), 'x');
    expect(() => build({ stateDir: STATE, outDir: foreign })).toThrow(/not empty/);
    expect(fs.existsSync(path.join(foreign, 'keep.txt'))).toBe(true);
  });
});

describe('served over HTTP (same behaviour as the static host)', () => {
  let server; let base;
  const call = (method, p) => new Promise((resolve, reject) => {
    const req = http.request(base + p, { method }, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
    req.on('error', reject); req.end();
  });
  beforeAll(async () => { server = createPublicServer({ dir: out }); await new Promise(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
  afterAll(() => new Promise(r => server.close(r)));

  test('pages return 200', async () => {
    for (const p of ['/', '/dashboard', '/receipts']) expect((await call('GET', p)).status).toBe(200);
    const data = loadPublicData({ stateDir: STATE });
    for (const r of data.receipts) expect((await call('GET', `/receipts/${r.id}`)).status).toBe(200);
  });
  test('run, registration and key endpoints are 404 on GET and 404/405 on every other method', async () => {
    const paths = ['/api/run', '/api/runs', '/api/stacks', '/api/stacks/glazyr', '/api/receipts/x', '/api/keys', '/stacks'];
    for (const p of paths) {
      expect((await call('GET', p)).status).toBe(404);
      for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect([404, 405]).toContain((await call(m, p)).status);
    }
  });
  test('writing anywhere is refused, including the pages themselves', async () => {
    for (const p of ['/', '/dashboard', '/receipts']) for (const m of ['POST', 'PUT', 'DELETE']) expect([404, 405]).toContain((await call(m, p)).status);
  });
  test('unknown paths and path traversal are 404', async () => {
    expect((await call('GET', '/nope')).status).toBe(404);
    expect((await call('GET', '/receipts/..%2F..%2Fpackage.json')).status).toBe(404);
    expect((await call('GET', '/../package.json')).status).toBe(404);
  });
});

describe('neutral-instrument copy', () => {
  test('visible text never frames the tool as winning or losing', () => {
    // privacy.html is the owner's policy text word for word ("so you don't lose them" is about form entries, not stacks)
    for (const f of walk(out).filter(x => x.endsWith('.html') && x !== 'privacy.html')) {
      const text = visibleText(fs.readFileSync(path.join(out, f), 'utf8'));
      expect(text).not.toMatch(/\b(win|wins|won|winner|winning|lose|loses|lost|loser|losing|beat|beats|beaten|defeat|defeats|victory|outperform\w*)\b/i);
    }
  });
});

describe('the state files are never written', () => {
  test('runs.json is byte-identical after all of the above', () => {
    expect(sha(path.join(STATE, 'runs.json'))).toBe(RUNS_BEFORE);
  });
});
