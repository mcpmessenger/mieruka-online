/**
 * run-status.test.js — run page state and run status on the public site:
 *   1. /run remembers its form and the visitor's receipt links (never the key); links open in a new tab
 *   2. a receipt address for an unfinished job shows its live status and refreshes; "not found" only
 *      when there is no receipt and no unfinished job
 *   3. /hosted lists in-flight runs with their status (intake GET /jobs)
 *   4. the queue confirmation names exactly the stacks submitted
 *   5. a failed receipt opens with expected vs observed and the one-line reason
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import crypto from 'crypto';
import { createIntake } from '../infra/api/intake.mjs';
import { renderRunPage, renderHostedReceipt, renderHostedPending, renderHostedIndex, failureSummary, queueExplanation, resultSummary, IN_FLIGHT_TEXT, RUN_STORE_KEY } from '../app/public/render-hosted.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// the hosted function as deployed: hosted.mjs beside render-hosted.js, render.js, data.js and agent-suite-index.js (build.js copies them so)
let createHostedHandler;
beforeAll(async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mieruka-hosted-func-'));
  fs.copyFileSync(path.join(ROOT, 'app', 'public', 'functions', 'hosted.mjs'), path.join(d, 'index.mjs'));
  for (const f of ['render-hosted.js', 'render.js', 'data.js', 'agent-suite-index.js']) fs.copyFileSync(path.join(ROOT, 'app', 'public', f), path.join(d, f));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ type: 'module' }));
  ({ createHostedHandler } = await import(path.join(d, 'index.mjs')));
});

// ── a tiny DOM, enough to run the /run page script ───────────────────────────
function fakeDom(html) {
  const byId = {}, listeners = {}, winListeners = {};
  const mk = (tag, attrs = {}) => {
    const el = { tagName: tag, children: [], attrs: { ...attrs }, value: attrs.value ?? '', checked: false, textContent: '', className: '', listeners: {},
      appendChild(c) { this._text = undefined; this._html = null; this.children.push(c); c.parentNode = this; return c; },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
      querySelector(sel) { const m = sel.match(/data-id="([^"]+)"/); const walk = n => { for (const c of n.children) { if (m && c.attrs['data-id'] === m[1]) return c; const r = walk(c); if (r) return r; } return null; }; return walk(this); } };
    Object.defineProperty(el, 'textContent', { get() { return el._html != null ? el._html.replace(/<[^>]+>/g, ' ') : (el._text ?? el.children.map(c => c.textContent).join('')); }, set(v) { el._text = String(v); el._html = null; el.children = []; } });
    Object.defineProperty(el, 'innerHTML', { get() { return el._html ?? ''; }, set(v) { el._html = String(v); el._text = undefined; el.children = []; } });
    return el;
  };
  for (const m of html.matchAll(/<(input|textarea|select|div|span|form|p)\b([^>]*)>/g)) {
    const attrs = Object.fromEntries([...m[2].matchAll(/(\w[\w-]*)="([^"]*)"/g)].map(a => [a[1], a[2]]));
    const el = mk(m[1], attrs);
    if (/\bchecked\b/.test(m[2])) el.checked = true;
    if (attrs.id) { byId[attrs.id] = el; el.id = attrs.id; }
    if (attrs.name === 'stack') { el.parentNode = { textContent: { glazyr: 'Glazyr MCP', playwright: 'Playwright MCP', axtree: 'AX Tree' }[attrs.value] }; (byId.__stacks ||= []).push(el); }
  }
  byId.provider.value = 'anthropic';
  const document = {
    getElementById: id => byId[id] ?? null,
    querySelectorAll: sel => (sel === 'input[name=stack]' ? byId.__stacks : []),
    createElement: tag => mk(tag), createTextNode: t => ({ textContent: t, children: [] }),
    title: '',
  };
  return { document, byId, listeners, winListeners, mk };
}

function runPageScript({ storage, fetchImpl }) {
  const html = renderRunPage();
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const dom = fakeDom(html);
  const window = { addEventListener: (t, fn) => { (dom.winListeners[t] ||= []).push(fn); } };
  const localStorage = { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) };
  const timers = [];
  new Function('document', 'window', 'localStorage', 'fetch', 'setTimeout', script)(dom.document, window, localStorage, fetchImpl, fn => timers.push(fn));
  // events bubble to the form, where the page listens
  const fire = (el, type, extra = {}) => [el, dom.byId.task].filter((x, i, a) => a.indexOf(x) === i).forEach(n => (n.listeners[type] ?? []).forEach(fn => fn({ target: el, preventDefault() {}, ...extra })));
  return { dom, fire, timers };
}
const flush = () => new Promise(r => setTimeout(r, 0));
const allText = el => (el.textContent ?? '');
const links = el => { const out = []; const walk = n => { for (const c of n.children ?? []) { if (c.tagName === 'a') out.push(c); walk(c); } }; walk(el); return out; };

describe('1 + 4. /run remembers, links open in a new tab, the confirmation names the stacks', () => {
  const KEY = 'sk-ant-api03-' + 'Q'.repeat(60);
  const queuedReply = stacks => async (url, init) => {
    if (url === '/api/jobs' && init?.method === 'POST') {
      const b = JSON.parse(init.body);
      return { status: 202, json: async () => ({ queued: b.stacks.map((s, i) => ({ jobId: `00000000-0000-4000-8000-00000000000${i + 1}`, stack: s, receiptUrl: `/receipts/00000000-0000-4000-8000-00000000000${i + 1}` })) }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'running' }) };
  };

  test('queue a task, leave, come back: form and list are restored; the key is never stored', async () => {
    const storage = new Map();
    const a = runPageScript({ storage, fetchImpl: queuedReply() });
    const { byId } = a.dom;
    byId.url.value = 'https://books.toscrape.com/'; byId.goal.value = 'Open the first book'; byId.etext.value = 'Price'; byId.eurl.value = '';
    byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    await flush(); await flush();
    expect(byId.key.value).toBe('');
    const shown = allText(byId.queued);
    expect(shown).toContain('You selected: Glazyr MCP, Playwright MCP \u2014 2 runs queued');
    const ls = links(byId.queued);
    expect(ls.map(l => l.href)).toEqual(['/receipts/00000000-0000-4000-8000-000000000001', '/receipts/00000000-0000-4000-8000-000000000002']);
    expect(ls.every(l => l.target === '_blank' && l.rel === 'noopener')).toBe(true);
    const stored = storage.get(RUN_STORE_KEY);
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain(KEY.slice(14, 30));
    expect(JSON.parse(stored).form).toMatchObject({ url: 'https://books.toscrape.com/', goal: 'Open the first book', etext: 'Price', stacks: ['glazyr', 'playwright'] });

    // a fresh load of /run (navigating away and back) restores everything from storage
    const b = runPageScript({ storage, fetchImpl: queuedReply() });
    expect(b.dom.byId.url.value).toBe('https://books.toscrape.com/');
    expect(b.dom.byId.goal.value).toBe('Open the first book');
    expect(b.dom.byId.etext.value).toBe('Price');
    expect(b.dom.byId.key.value).toBe('');
    expect(allText(b.dom.byId.queued)).toContain('You selected: Glazyr MCP, Playwright MCP \u2014 2 runs queued');
    expect(links(b.dom.byId.queued)).toHaveLength(2);
    // and a back-button return from the page cache restores too
    expect(b.dom.winListeners.pageshow).toHaveLength(1);
  });

  test('the confirmation names exactly the boxes checked', async () => {
    const storage = new Map();
    const a = runPageScript({ storage, fetchImpl: queuedReply() });
    const { byId } = a.dom;
    byId.__stacks.forEach(b => { b.checked = b.value === 'axtree'; });
    byId.url.value = 'https://httpbin.org/forms/post'; byId.goal.value = 'g'; byId.etext.value = 't'; byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    await flush(); await flush();
    expect(allText(byId.queued)).toContain('You selected: AX Tree \u2014 1 run queued');
    expect(allText(byId.queued)).not.toContain('Glazyr');
  });

  test('typing in the form is remembered, except the key field', () => {
    const storage = new Map();
    const a = runPageScript({ storage, fetchImpl: queuedReply() });
    a.dom.byId.goal.value = 'half-typed goal';
    a.fire(a.dom.byId.goal, 'input');
    a.dom.byId.key.value = KEY;
    a.fire(a.dom.byId.key, 'input');
    expect(JSON.parse(storage.get(RUN_STORE_KEY)).form.goal).toBe('half-typed goal');
    expect(storage.get(RUN_STORE_KEY)).not.toContain(KEY);
  });
});

describe('2. receipt addresses for unfinished jobs show live status; not found only for unknown IDs', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const api = routes => async url => { const p = new URL(url, 'http://api').pathname; const r = routes[p]; return r ? { ok: true, status: 200, json: async () => r } : { ok: false, status: 404, json: async () => ({ error: 'not found' }) }; };
  const call = async (handler, id) => { const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ?? ''; } }; await handler({ method: 'GET', url: `/hosted?id=${id}` }, res); return res; };

  test.each(['queued', 'running', 'verifying'])('a %s job shows its status and refreshes itself', async status => {
    const res = await call(createHostedHandler({ fetchImpl: api({ [`/jobs/${ID}`]: { jobId: ID, status, stack: 'glazyr', startedAt: '2026-12-04T00:00:00Z' } }) }), ID);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`data-status="${status}"`);
    expect(res.body).toContain('Glazyr MCP');
    expect(res.body).toMatch(/fetch\('\/api\/jobs\/' \+ encodeURIComponent\(id\)/);
    expect(res.body).toMatch(/location\.reload\(\)/);
    expect(res.body).not.toContain('Not found');
  });
  test('a finished job shows its receipt', async () => {
    const rec = { kind: 'task', status: 'done', stack: 'glazyr', verifier: { verdict: 'PASS', reason: 'ok', methodId: 'page-state/v2', evidence: { checks: [] } }, receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 10, latencyMs: 1, success: true }] }, results: [] };
    const res = await call(createHostedHandler({ fetchImpl: api({ [`/receipts/${ID}`]: rec, [`/jobs/${ID}`]: { status: 'done' } }) }), ID);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<h1>Hosted receipt</h1>');
  });
  test('an ID that was never a job is not found', async () => {
    const res = await call(createHostedHandler({ fetchImpl: api({}) }), ID);
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('Not found');
  });
  test('a finished job whose receipt was removed is not found (it does not spin forever)', async () => {
    const res = await call(createHostedHandler({ fetchImpl: api({ [`/jobs/${ID}`]: { jobId: ID, status: 'stopped' } }) }), ID);
    expect(res.statusCode).toBe(404);
  });
  test('a finished edition job redirects to its receipt filed under the harness run id', async () => {
    const RUN = '99999999-2222-4333-8444-555555555555';
    const res = await call(createHostedHandler({ fetchImpl: api({ [`/jobs/${ID}`]: { jobId: ID, status: 'done', receiptId: RUN } }) }), ID);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/receipts/${RUN}`);
  });
  test('the supervisor marks a task "verifying" when the task runner says so, and never lets it land after the final status', () => {
    const sup = fs.readFileSync(path.join(ROOT, 'infra', 'box', 'supervisor.mjs'), 'utf8');
    const task = sup.slice(sup.indexOf('async function jobTask'), sup.indexOf('// ── main'));
    expect(task).toMatch(/all\.includes\('MIERUKA-PHASE verifying'\)/);
    expect(task).toMatch(/setJobStatus\('verifying'\)/);
    const main = sup.slice(sup.indexOf('async function main'));
    expect(main.indexOf('await pendingStatus')).toBeGreaterThan(0);
    expect(main.indexOf('await pendingStatus')).toBeLessThan(main.indexOf("status: outcome.status"));
    const run = fs.readFileSync(path.join(ROOT, 'harness', 'hosted', 'run-task.js'), 'utf8');
    expect(run).toMatch(/PHASE_VERIFYING = 'MIERUKA-PHASE verifying'/);
    expect(run.indexOf("onPhase?.('verifying')")).toBeLessThan(run.indexOf('pageState = await readPageState()'));
  });
});

describe('3. /hosted lists in-flight runs', () => {
  function intake(store, modified) {
    return createIntake({
      env: {}, put: async (k, b) => { store.set(k, b); }, get: async k => store.get(k) ?? null, list: async () => [],
      listJobs: async since => [...store.keys()].filter(k => k.startsWith('jobs/') && modified.get(k) >= since).map(k => ({ id: k.slice(5, -5), lastModified: new Date(modified.get(k)).toISOString() })),
      send: async () => {}, encrypt: async () => '', bumpQuota: async () => true, dispatch: async () => {},
      now: () => new Date('2026-12-04T01:00:00Z'), log: () => {},
    });
  }
  test('GET /jobs returns queued, running and verifying jobs with public fields only', async () => {
    const store = new Map(), modified = new Map(), t = Date.parse('2026-12-04T00:59:00Z');
    const put = (id, doc, at = t) => { store.set(`jobs/${id}.json`, JSON.stringify(doc)); modified.set(`jobs/${id}.json`, at); };
    put('aaaaaaaa-0000-4000-8000-000000000001', { jobId: 'aaaaaaaa-0000-4000-8000-000000000001', kind: 'task', status: 'queued', stack: 'glazyr', queuedAt: '2026-12-04T00:59:00Z', task: { url: 'https://x.test/', goal: 'secret-ish goal' } });
    put('aaaaaaaa-0000-4000-8000-000000000002', { jobId: 'aaaaaaaa-0000-4000-8000-000000000002', kind: 'task', status: 'running', stack: 'playwright', startedAt: '2026-12-04T00:59:30Z', box: { instanceId: 'i-1' } });
    put('aaaaaaaa-0000-4000-8000-000000000003', { jobId: 'aaaaaaaa-0000-4000-8000-000000000003', kind: 'task', status: 'verifying', stack: 'axtree' });
    put('aaaaaaaa-0000-4000-8000-000000000004', { jobId: 'aaaaaaaa-0000-4000-8000-000000000004', kind: 'task', status: 'done', stack: 'glazyr' });
    put('aaaaaaaa-0000-4000-8000-000000000005', { jobId: 'aaaaaaaa-0000-4000-8000-000000000005', kind: 'task', status: 'running' }, Date.parse('2026-12-03T20:00:00Z'));   // outside the window
    const r = await intake(store, modified)({ requestContext: { http: { method: 'GET' } }, rawPath: '/jobs', headers: {} });
    expect(r.statusCode).toBe(200);
    const jobs = JSON.parse(r.body).jobs;
    expect(jobs.map(j => [j.status, j.stack]).sort()).toEqual([['queued', 'glazyr'], ['running', 'playwright'], ['verifying', 'axtree']]);
    expect(r.body).not.toContain('secret-ish goal');
    expect(r.body).not.toContain('i-1');
  });
  test('the /hosted page shows them with their status, above the recorded receipts', () => {
    const html = renderHostedIndex([{ id: 'bbbbbbbb-0000-4000-8000-000000000009', lastModified: '2026-12-04T00:00:00Z' }], [{ jobId: 'aaaaaaaa-0000-4000-8000-000000000002', status: 'running', stack: 'playwright', startedAt: '2026-12-04T00:59:30Z' }]);
    expect(html.indexOf('In flight')).toBeLessThan(html.indexOf('Recorded'));
    expect(html).toContain('href="/receipts/aaaaaaaa-0000-4000-8000-000000000002"');
    expect(html).toContain('<strong>running</strong>');
    expect(html).toContain('Playwright MCP');
    expect(html).toMatch(/location\.reload\(\)/);
  });
  test('the hosted function asks the intake for both lists', async () => {
    const seen = [];
    const fetchImpl = async url => { seen.push(new URL(url, 'http://api').pathname); return { ok: true, status: 200, json: async () => (url.endsWith('/jobs') ? { jobs: [{ jobId: 'aaaaaaaa-0000-4000-8000-000000000002', status: 'queued', stack: 'glazyr' }] } : { receipts: [] }) }; };
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
    await createHostedHandler({ fetchImpl })({ method: 'GET', url: '/hosted' }, res);
    expect(seen.sort()).toEqual(['/jobs', '/receipts']);
    expect(res.body).toContain('<strong>queued</strong>');
  });
  test('the API may list job records (and only receipts and jobs)', () => {
    const yaml = fs.readFileSync(path.join(ROOT, 'infra', 'api.yaml'), 'utf8');
    expect(yaml).toMatch(/'s3:prefix': \['receipts\/\*', 'jobs\/\*'\]/);
  });
});

describe('5. a failed receipt opens with expected vs observed and the reason', () => {
  const base = { kind: 'task', task: { url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 'Slow States of Collapse', url: 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html' } }, receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 100, latencyMs: 1, success: false }] }, results: [] };
  test('verifier mismatch: expected text and URL, observed text and URL, the one-line reason, before the detail', () => {
    const rec = { ...base, status: 'done', verifier: { verdict: 'FAIL', methodId: 'page-state/v2', reason: 'the final URL is https://books.toscrape.com/catalogue/olio_984/index.html, expected https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html',
      evidence: { finalUrl: 'https://books.toscrape.com/catalogue/olio_984/index.html', pageExcerpt: 'Olio £23.88 In stock', checks: [{ kind: 'text', expected: 'Slow States of Collapse', found: false }, { kind: 'url', found: false }] } } };
    const html = renderHostedReceipt(rec, 'x1234567');
    const top = html.slice(0, html.indexOf('class="meta-row"'));
    expect(top).toContain('Why this run failed:');
    expect(top).toContain('the final URL is https://books.toscrape.com/catalogue/olio_984/index.html');
    expect(top).toContain('<code>Slow States of Collapse</code>');
    expect(top).toContain('<code>https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html</code>');
    expect(top).toContain('Olio £23.88 In stock');
    expect(top).toContain('<code>https://books.toscrape.com/catalogue/olio_984/index.html</code>');
    for (const k of ['Expected text', 'Expected URL', 'Observed text', 'Observed URL']) expect(top).toContain(k);
  });
  test('stopped by a cap: the cap is the first words of the reason', () => {
    const rec = { ...base, status: 'stopped', stoppedBy: 'token cap (200,000 tokens)', verifier: { verdict: 'FAIL', methodId: 'page-state/v2', reason: 'the final page does not contain "x"', evidence: { finalUrl: 'https://a.test/', pageExcerpt: 'abc', checks: [] } } };
    expect(failureSummary(rec)).toMatch(/Why this run failed:<\/strong><\/span> stopped by the token cap \(200,000 tokens\) before the goal was reached; the final page does not contain/);
  });
  test('a passing receipt has no failure summary', () => {
    const rec = { ...base, status: 'done', receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 1, latencyMs: 1, success: true }] }, verifier: { verdict: 'PASS', methodId: 'page-state/v2', reason: 'ok', evidence: { checks: [] } } };
    expect(failureSummary(rec)).toBe('');
    expect(renderHostedReceipt(rec, 'x1234567')).not.toContain('Why this run failed');
  });
  test('a run that never read a page says so', () => {
    const rec = { ...base, status: 'failed', error: 'could not connect', verifier: { verdict: 'FAIL', methodId: 'page-state/v2', reason: 'the run did not complete: could not connect', evidence: { finalUrl: null, checks: [] } } };
    const s = failureSummary(rec);
    expect(s).toContain('no page text was read');
    expect(s).toMatch(/Observed URL<\/strong><\/td><td>none/);
  });
});

// ── the stuck queue (c24a82da): every queued run says why it waits, and none waits forever ───────────
function inlineCode(fn) {
  const yaml = fs.readFileSync(path.join(ROOT, 'infra', 'compute.yaml'), 'utf8');
  const start = yaml.indexOf(`FunctionName: !Sub '\${Prefix}-${fn}'`);
  const z = yaml.indexOf('ZipFile: |', start) + 'ZipFile: |'.length;
  const end = yaml.indexOf('      Tags:', z);
  return yaml.slice(z, end).split('\n').map(l => l.replace(/^ {10}/, '')).join('\n').trim();
}
function loadLambda(code, mods, env) {
  const module = { exports: {} };
  const proc = { env };
  new Function('require', 'module', 'exports', 'process', code)(n => mods[n], module, module.exports, proc);
  return module.exports.handler;
}
const cmd = name => class { constructor(input) { this.name = name; this.input = input; } };

describe('queue: dispatcher state, queue timeout, and the status page', () => {
  test('inline Lambda code stays under the 4,096-character ZipFile limit', () => {
    for (const fn of ['dispatcher', 'sweeper']) expect(inlineCode(fn).length).toBeLessThan(4096);
  });

  test('the dispatcher records its decision, and a failed launch, where queued runs can read it', async () => {
    const puts = [];
    const mods = (runErr) => ({
      '@aws-sdk/client-sqs': { SQSClient: class { async send() { return { Attributes: { ApproximateNumberOfMessages: '1', ApproximateNumberOfMessagesNotVisible: '0' } }; } }, GetQueueAttributesCommand: cmd('gqa') },
      '@aws-sdk/client-ec2': { EC2Client: class { async send(c) { if (c.name === 'run') { if (runErr) throw Object.assign(new Error('explicit deny'), { name: 'UnauthorizedOperation' }); return { Instances: [{ InstanceId: 'i-new' }] }; } return { Reservations: [] }; } }, DescribeInstancesCommand: cmd('desc'), RunInstancesCommand: cmd('run') },
      '@aws-sdk/client-s3': { S3Client: class { async send(c) { puts.push(c.input); } }, PutObjectCommand: cmd('put') },
    });
    const env = { MAX_CONCURRENT: '2', BUCKET: 'b', QUEUE_URL: 'q', SUBNET_ID: 's', LAUNCH_TEMPLATE_ID: 'lt', PROJECT: 'mieruka-online' };
    const ok = await loadLambda(inlineCode('dispatcher'), mods(false), env)();
    expect(ok).toMatchObject({ waiting: 1, boxes: 0, launched: ['i-new'], launchError: null });
    expect(puts[0].Key).toBe('dispatch/state.json');
    await expect(loadLambda(inlineCode('dispatcher'), mods(true), env)()).rejects.toThrow(/UnauthorizedOperation/);
    expect(JSON.parse(puts[1].Body).launchError).toMatch(/UnauthorizedOperation: explicit deny/);
  });

  test('the sweeper fails a job still queued past the timeout, with the dispatcher state as the reason; younger and started jobs are left alone', async () => {
    const now = Date.now(), min = 60_000;
    const store = new Map([
      ['jobs/old-queued.json', { body: { jobId: 'old-queued', status: 'queued', stack: 'playwright', queuedAt: new Date(now - 50 * min).toISOString() }, at: now - 50 * min }],
      ['jobs/young-queued.json', { body: { jobId: 'young-queued', status: 'queued', queuedAt: new Date(now - 5 * min).toISOString() }, at: now - 5 * min }],
      ['jobs/old-done.json', { body: { jobId: 'old-done', status: 'done', queuedAt: new Date(now - 60 * min).toISOString() }, at: now - 60 * min }],
      ['dispatch/state.json', { body: { at: new Date(now - min).toISOString(), waiting: 1, boxes: 2, max: 2, launchError: null }, at: now }],
    ]);
    const mods = {
      '@aws-sdk/client-ec2': { EC2Client: class { async send() { return { Reservations: [] }; } }, DescribeInstancesCommand: cmd('desc'), TerminateInstancesCommand: cmd('term') },
      '@aws-sdk/client-sqs': { SQSClient: class { async send() { return { Messages: [] }; } }, ReceiveMessageCommand: cmd('recv'), DeleteMessageCommand: cmd('del') },
      '@aws-sdk/client-s3': { S3Client: class { async send(c) {
        if (c.name === 'list') return { Contents: [...store.keys()].filter(k => k.startsWith(c.input.Prefix)).map(k => ({ Key: k, LastModified: new Date(store.get(k).at) })) };
        if (c.name === 'get') { const v = store.get(c.input.Key); if (!v) throw new Error('NoSuchKey'); return { Body: { transformToString: async () => JSON.stringify(v.body) } }; }
        if (c.name === 'put') store.set(c.input.Key, { body: JSON.parse(c.input.Body), at: now });
      } }, PutObjectCommand: cmd('put'), GetObjectCommand: cmd('get'), ListObjectsV2Command: cmd('list') },
    };
    const out = await loadLambda(inlineCode('sweeper'), mods, { MAX_AGE_MINUTES: '35', DLQ_URL: 'dlq', BUCKET: 'b', QUEUE_TIMEOUT_MINUTES: '45' })();
    expect(out.expired).toEqual(['old-queued']);
    const failed = store.get('jobs/old-queued.json').body;
    expect(failed).toMatchObject({ status: 'failed', expired: true, stack: 'playwright' });
    expect(failed.error).toMatch(/^not started within 45 minutes of queueing; it will not run\. Last dispatcher state: 1 run\(s\) waiting, 2 of 2 runner boxes busy/);
    expect(store.get('jobs/young-queued.json').body.status).toBe('queued');
    expect(store.get('jobs/old-done.json').body.status).toBe('done');
  });

  test('a box that receives a job failed by the queue timeout does not run it', () => {
    const sup = fs.readFileSync(path.join(ROOT, 'infra', 'box', 'supervisor.mjs'), 'utf8');
    const main = sup.slice(sup.indexOf('async function main'));
    const skip = main.indexOf("prior?.status === 'failed' && prior.expired");
    expect(skip).toBeGreaterThan(0);
    expect(skip).toBeLessThan(main.indexOf("inFlight('running')"));
    const yaml = fs.readFileSync(path.join(ROOT, 'infra', 'compute.yaml'), 'utf8');
    const runner = yaml.slice(yaml.indexOf('RunnerRole:'), yaml.indexOf('RunnerInstanceProfile:'));
    expect(runner).toMatch(/Action: 's3:GetObject'\n\s+Resource: !Sub \['arn:aws:s3:::\$\{B\}\/jobs\/\*'/);
  });

  test('GET /jobs/<id> adds the dispatcher state to a queued job only', async () => {
    const store = new Map([
      ['jobs/aaaaaaaa-0000-4000-8000-000000000001.json', JSON.stringify({ jobId: 'aaaaaaaa-0000-4000-8000-000000000001', status: 'queued', stack: 'playwright' })],
      ['jobs/aaaaaaaa-0000-4000-8000-000000000002.json', JSON.stringify({ jobId: 'aaaaaaaa-0000-4000-8000-000000000002', status: 'running' })],
      ['dispatch/state.json', JSON.stringify({ at: '2026-12-04T02:30:00Z', waiting: 1, boxes: 2, booting: 0, max: 2, launched: ['i-x'], launchError: null, inFlight: 2 })],
    ]);
    const h = createIntake({ env: {}, put: async () => {}, get: async k => store.get(k) ?? null, list: async () => [], send: async () => {}, encrypt: async () => '', bumpQuota: async () => true, dispatch: async () => {}, log: () => {} });
    const q = JSON.parse((await h({ requestContext: { http: { method: 'GET' } }, rawPath: '/jobs/aaaaaaaa-0000-4000-8000-000000000001', headers: {} })).body);
    expect(q.dispatch).toEqual({ at: '2026-12-04T02:30:00Z', waiting: 1, boxes: 2, booting: 0, max: 2, newestBoxAt: null, launchError: null });
    expect(q.queueTimeoutMinutes).toBe(45);
    const r = JSON.parse((await h({ requestContext: { http: { method: 'GET' } }, rawPath: '/jobs/aaaaaaaa-0000-4000-8000-000000000002', headers: {} })).body);
    expect(r.dispatch).toBeUndefined();
  });

  test('the heading matches the state: queued says it is waiting for a box, and why; running says run in progress', () => {
    const queued = renderHostedPending({ status: 'queued', stack: 'playwright', queuedAt: new Date(Date.now() - 6 * 60_000).toISOString(), queueTimeoutMinutes: 45, dispatch: { at: '2026-12-04T02:25:51Z', waiting: 3, boxes: 2, booting: 2, max: 2 } }, 'c24a82da-6457-4c76-a3a3-51d0638cb5e0');
    expect(queued).toContain('<h1>Queued \u2014 waiting for a runner box</h1>');
    expect(queued).not.toContain('Run in progress');
    expect(queued).toContain('2 runner box(es) starting');
    expect(queued).toContain('3 run(s) waiting');
    expect(queued).toContain('(6 min ago)');
    expect(queued).toContain('A run still queued 45 minutes after queueing is failed with the reason and does not run late.');
    const busy = queueExplanation({ dispatch: { waiting: 1, boxes: 2, booting: 0, max: 2 }, queueTimeoutMinutes: 45 });
    expect(busy).toMatch(/^All 2 runner boxes are busy with other runs; 1 run\(s\) waiting/);
    expect(queueExplanation({ dispatch: { launchError: 'UnauthorizedOperation: denied', waiting: 1, boxes: 0, max: 2 } })).toMatch(/^Launching runner boxes is failing right now: UnauthorizedOperation: denied/);
    expect(queueExplanation({})).toMatch(/^Waiting for the dispatcher/);
    for (const status of ['running', 'verifying']) {
      const html = renderHostedPending({ status, stack: 'playwright', startedAt: '2026-12-04T02:32:36Z' }, 'c24a82da-6457-4c76-a3a3-51d0638cb5e0');
      expect(html).toContain('<h1>Run in progress</h1>');
      expect(html).not.toContain('Queued \u2014');
    }
  });

  test('a job ended by the queue timeout shows its reason, not "not found"; a removed receipt stays not found', async () => {
    const ID = '11111111-2222-4333-8444-555555555556';
    const routes = { [`/jobs/${ID}`]: { jobId: ID, status: 'failed', expired: true, stack: 'playwright', error: 'not started within 45 minutes of queueing; it will not run. Last dispatcher state: 1 run(s) waiting, 2 of 2 runner boxes busy at 2026-12-04T03:00:00Z' } };
    const REMOVED = '4d8fddaf-fb0e-4ef8-ae6c-9ace92fd77d9';
    routes[`/jobs/${REMOVED}`] = { jobId: REMOVED, status: 'stopped', receiptId: REMOVED, error: null };
    const fetchImpl = async url => { const p = new URL(url, 'http://api').pathname; const r = routes[p]; return r ? { ok: true, status: 200, json: async () => r } : { ok: false, status: 404, json: async () => ({}) }; };
    const call = async id => { const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } }; await createHostedHandler({ fetchImpl })({ method: 'GET', url: `/hosted?id=${id}` }, res); return res; };
    const ended = await call(ID);
    expect(ended.statusCode).toBe(200);
    expect(ended.body).toContain('<h1>Run ended without a receipt</h1>');
    expect(ended.body).toContain('Not started:');
    expect(ended.body).toContain('not started within 45 minutes of queueing');
    expect((await call(REMOVED)).statusCode).toBe(404);
  });

  test('the run page copy: the start URL placeholder is an example, and both expectations must match', () => {
    const html = renderRunPage();
    expect(html).toContain('placeholder="Example: https://httpbin.org/forms/post"');
    expect(html).toContain('The grey address is an example, not a value.');
    expect(html).not.toMatch(/id="url"[^>]*value=/);
    expect(html).toContain('If you give both text and URL, both must match.');
    expect(html.indexOf('If you give both text and URL, both must match.')).toBeLessThan(html.indexOf('id="etext"'));
  });
});

// ── inline results on /run ────────────────────────────────────────────────────────────────────
describe('inline results on /run', () => {
  const KEY = 'sk-ant-api03-' + 'R'.repeat(60);
  const jid = i => `00000000-0000-4000-8000-00000000010${i}`;
  const receipt = ({ stack, served, input, output, latency, pass, reason, finalUrl, excerpt }) => ({
    kind: 'task', status: 'done', stack,
    task: { url: 'https://books.toscrape.com/catalogue/category/books/poetry_23/index.html', goal: 'g', expected: { text: 'Slow States of Collapse', url: 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html' } },
    receipt: { stacks: [{ stack, tokensTotal: served, latencyMs: latency, success: pass }] }, results: [],
    agent: { provider: 'anthropic', model: 'claude-sonnet-5-5', turns: 2, modelUsage: { input, output } },
    verifier: { verdict: pass ? 'PASS' : 'FAIL', methodId: 'page-state/v2', reason: reason ?? 'the final page shows the expected end-state', evidence: { finalUrl, pageExcerpt: excerpt ?? '', checks: [{ kind: 'text', expected: 'Slow States of Collapse', found: pass }, { kind: 'url', found: pass, actual: finalUrl }] } },
  });
  const textOf = n => (n.textContent ?? '');
  const cards = byId => { const out = []; const walk = n => { for (const c of n.children ?? []) { if (c.className === 'run-card') out.push(c); walk(c); } }; walk(byId.queued); return out; };
  const find = (n, cls) => { for (const c of n.children ?? []) { if (c.className === cls) return c; const r = find(c, cls); if (r) return r; } return null; };
  // a fake site: POST queues the given stacks; status follows a script per job; /result serves the receipt summary
  function site(stacks, script, receipts) {
    const calls = [];
    const step = {};
    const fetchImpl = async (url, init) => {
      calls.push(url);
      if (url === '/api/jobs' && init?.method === 'POST') return { status: 202, ok: true, json: async () => ({ queued: stacks.map((s, i) => ({ jobId: jid(i + 1), stack: s, receiptUrl: `/receipts/${jid(i + 1)}` })) }) };
      const m = url.match(/^\/api\/jobs\/([^/]+)(\/result)?$/);
      const id = decodeURIComponent(m[1]);
      if (m[2]) return receipts[id] ? { status: 200, ok: true, json: async () => resultSummary(receipts[id], id) } : { status: 200, ok: true, json: async () => ({ id, status: 'running', final: false }) };
      const seq = script[id]; const k = step[id] = Math.min((step[id] ?? -1) + 1, seq.length - 1);
      return { status: 200, ok: true, json: async () => ({ jobId: id, status: seq[k] }) };
    };
    return { fetchImpl, calls };
  }
  const submit = async (a, stacks) => {
    const { byId } = a.dom;
    byId.__stacks.forEach(b => { b.checked = stacks.includes(b.value); });
    byId.url.value = 'https://books.toscrape.com/catalogue/category/books/poetry_23/index.html'; byId.goal.value = 'g'; byId.etext.value = 'Slow States of Collapse'; byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
  };
  const tick = async a => { const t = a.timers.shift(); if (t) t(); for (let i = 0; i < 6; i++) await flush(); return !!t; };

  test('one stack: the card moves queued \u2192 running \u2192 verifying \u2192 the final verdict with token counts, no clicks; polling then stops', async () => {
    const rec = receipt({ stack: 'axtree', served: 1820, input: 3000, output: 120, latency: 21644, pass: true, finalUrl: 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html' });
    const receipts = {};
    const s = site(['axtree'], { [jid(1)]: ['queued', 'running', 'verifying', 'done'] }, receipts);
    const storage = new Map();
    const a = runPageScript({ storage, fetchImpl: s.fetchImpl });
    await submit(a, ['axtree']);
    const seen = [textOf(cards(a.dom.byId)[0])];                                // right after queueing (the first poll has run)
    for (let i = 0; i < 3; i++) { await tick(a); seen.push(textOf(cards(a.dom.byId)[0])); }
    expect(seen[0]).toContain(IN_FLIGHT_TEXT.queued);
    expect(seen.some(t => t.includes(IN_FLIGHT_TEXT.running))).toBe(true);
    expect(seen.some(t => t.includes(IN_FLIGHT_TEXT.verifying))).toBe(true);
    receipts[jid(1)] = rec;                                                     // the receipt lands when the job ends
    await tick(a); await tick(a);
    const b = a;
    const c = textOf(cards(b.dom.byId)[0]);
    expect(c).toContain('AX Tree');
    expect(c).not.toContain('AX Tree (raw CDP)');
    expect(c).toContain('PASS');
    expect(c).toContain('Served tokens: 1,820');
    expect(c).toContain('Model tokens: 3,000 in / 120 out (claude-sonnet-5-5)');
    expect(c).toContain('Duration: 21.6 s');
    expect(c).toContain('Expected end state: text "Slow States of Collapse" and URL https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html');
    expect(c).toContain('Shareable copy: receipt 00000000');
    expect(find(cards(b.dom.byId)[0], 'run-failure')).toBeNull();
    // every card is final: polling stops (the last scheduled tick schedules nothing)
    while (b.timers.length) await tick(b);
    const before = s.calls.length; await tick(b);
    expect(s.calls.length).toBe(before);
    expect(s.calls.filter(u => u.endsWith('/result'))).toHaveLength(1);          // the result is fetched once
    expect(b.timers).toHaveLength(0);
    expect(storage.get(RUN_STORE_KEY)).not.toContain(KEY);
  });

  test('the live card walks the states in place on the same page (status endpoint only, until the job ends)', async () => {
    const s = site(['glazyr'], { [jid(1)]: ['queued', 'running', 'verifying', 'verifying'] }, {});
    const a = runPageScript({ storage: new Map(), fetchImpl: s.fetchImpl });
    await submit(a, ['glazyr']);
    for (let i = 0; i < 4; i++) await tick(a);
    expect(s.calls.filter(u => u.endsWith('/result'))).toHaveLength(0);
    expect(textOf(cards(a.dom.byId)[0])).toContain(IN_FLIGHT_TEXT.verifying);
  });

  test('two stacks: both cards finish inline and the comparison strip shows served tokens lowest first with the ratio vs the highest', async () => {
    const receipts = {
      [jid(1)]: receipt({ stack: 'glazyr', served: 12459, input: 28365, output: 860, latency: 16530, pass: true, finalUrl: 'u' }),
      [jid(2)]: receipt({ stack: 'playwright', served: 25515, input: 50196, output: 879, latency: 105136, pass: true, finalUrl: 'u' }),
    };
    const s = site(['glazyr', 'playwright'], { [jid(1)]: ['done'], [jid(2)]: ['done'] }, receipts);
    const a = runPageScript({ storage: new Map(), fetchImpl: s.fetchImpl });
    await submit(a, ['glazyr', 'playwright']);
    await tick(a); await tick(a);
    const cs = cards(a.dom.byId);
    expect(cs.map(c => textOf(c).includes('PASS'))).toEqual([true, true]);
    const strip = find(a.dom.byId.queued, 'compare-strip');
    expect(strip).not.toBeNull();
    const t = textOf(strip);
    expect(t.indexOf('Glazyr MCP')).toBeLessThan(t.indexOf('Playwright MCP'));
    expect(t).toContain('12,459 tokens');
    expect(t).toContain('25,515 tokens');
    expect(t).toContain('2.0\u00d7 fewer served tokens than Playwright MCP');        // 25515 / 12459 = 2.05
    expect(t).toContain('the highest served-token count here');
    expect(t).not.toMatch(/\b(win|wins|won|winner|winning|lose|loses|lost|loser|losing|beat|beats|beaten|defeat|victory|outperform\w*)\b/i);
    // the figures are the receipts' figures
    expect(resultSummary(receipts[jid(1)], jid(1)).servedTokens).toBe(12459);
    expect(resultSummary(receipts[jid(2)], jid(2)).servedTokens).toBe(25515);
  });

  test('no comparison strip until every run of the submission has finished', async () => {
    const receipts = { [jid(1)]: receipt({ stack: 'glazyr', served: 100, input: 1, output: 1, latency: 1, pass: true, finalUrl: 'u' }) };
    const s = site(['glazyr', 'playwright'], { [jid(1)]: ['done'], [jid(2)]: ['running'] }, receipts);
    const a = runPageScript({ storage: new Map(), fetchImpl: s.fetchImpl });
    await submit(a, ['glazyr', 'playwright']);
    await tick(a); await tick(a);
    expect(find(a.dom.byId.queued, 'compare-strip')).toBeNull();
    expect(a.timers.length).toBeGreaterThan(0);                                 // still polling for the live one
  });

  test('reloading /run mid-run restores the cards with their live status and resumes polling', async () => {
    const storage = new Map();
    const s = site(['playwright'], { [jid(1)]: ['running', 'running'] }, {});
    const a = runPageScript({ storage, fetchImpl: s.fetchImpl });
    await submit(a, ['playwright']);
    await tick(a);
    expect(textOf(cards(a.dom.byId)[0])).toContain(IN_FLIGHT_TEXT.running);
    const s2 = site(['playwright'], { [jid(1)]: ['verifying'] }, {});
    const b = runPageScript({ storage, fetchImpl: s2.fetchImpl });
    expect(textOf(cards(b.dom.byId)[0])).toContain(IN_FLIGHT_TEXT.running);    // restored before any network call
    for (let i = 0; i < 6; i++) await flush();
    expect(s2.calls).toContain(`/api/jobs/${jid(1)}`);                          // polling resumed
    expect(textOf(cards(b.dom.byId)[0])).toContain(IN_FLIGHT_TEXT.verifying);
    expect(storage.get(RUN_STORE_KEY)).not.toContain(KEY);
  });

  test('a failed run shows the same "Why this run failed" block inline as its receipt page', async () => {
    const rec = receipt({ stack: 'playwright', served: 29040, input: 210188, output: 1257, latency: 178891, pass: false, reason: 'the final page does not contain "Slow States of Collapse"', finalUrl: 'chrome-error://chromewebdata/', excerpt: 'This site can\u2019t be reached' });
    rec.status = 'stopped'; rec.stoppedBy = 'token cap (200,000 tokens)';
    const s = site(['playwright'], { [jid(1)]: ['stopped'] }, { [jid(1)]: rec });
    const a = runPageScript({ storage: new Map(), fetchImpl: s.fetchImpl });
    await submit(a, ['playwright']);
    await tick(a); await tick(a);
    const c = cards(a.dom.byId)[0];
    expect(textOf(c)).toContain('FAIL');
    expect(textOf(c)).toContain('Stopped by: token cap (200,000 tokens)');
    const inline = find(c, 'run-failure').innerHTML;
    expect(inline).toBe(failureSummary(rec));
    expect(renderHostedReceipt(rec, jid(1))).toContain(inline);                // the receipt page shows exactly this block
    expect(inline).toContain('Why this run failed:');
  });

  test('GET /api/jobs/<id>/result: receipt figures, live status, ended reason, or not found', async () => {
    const ID = '22222222-2222-4333-8444-555555555555';
    const rec = receipt({ stack: 'glazyr', served: 695, input: 5670, output: 223, latency: 32252, pass: true, finalUrl: 'u' });
    const call = async routes => {
      const fetchImpl = async url => { const p = new URL(url, 'http://api').pathname; const r = routes[p]; return r ? { ok: true, status: 200, json: async () => r } : { ok: false, status: 404, json: async () => ({}) }; };
      const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b; } };
      await createHostedHandler({ fetchImpl })({ method: 'GET', url: `/hosted?id=${ID}&format=result` }, res);
      return { status: res.statusCode, type: res.headers['content-type'], body: JSON.parse(res.body) };
    };
    const done = await call({ [`/receipts/${ID}`]: rec });
    expect(done.type).toBe('application/json');
    expect(done.body).toMatchObject({ final: true, verdict: 'PASS', stack: 'glazyr', servedTokens: 695, modelTokens: { input: 5670, output: 223 }, durationMs: 32252, failed: false, failureHtml: '', receiptUrl: `/receipts/${ID}` });
    expect((await call({ [`/jobs/${ID}`]: { jobId: ID, status: 'running' } })).body).toEqual({ id: ID, status: 'running', final: false });
    const ended = await call({ [`/jobs/${ID}`]: { jobId: ID, status: 'failed', expired: true, stack: 'playwright', error: 'not started within 45 minutes of queueing' } });
    expect(ended.body).toMatchObject({ final: true, verdict: 'FAIL', failed: true });
    expect(ended.body.failureHtml).toContain('not started within 45 minutes of queueing');
    expect((await call({})).status).toBe(404);
  });

  test('the result route is deployed read-only, ahead of the write-method guard', async () => {
    const { vercelConfig } = await import('../app/public/build.js');
    const routes = vercelConfig([]).routes;
    const i = routes.findIndex(r => r.src === '^/api/jobs/([A-Za-z0-9-]{8,64})/result$');
    expect(routes[i]).toEqual({ src: '^/api/jobs/([A-Za-z0-9-]{8,64})/result$', methods: ['GET', 'HEAD'], dest: '/hosted?id=$1&format=result' });
    expect(i).toBeLessThan(routes.findIndex(r => r.status === 405));
  });
});

// ── the per-visitor daily run cap: 50, shown as runs left, limit-stopped runs never measured ───────────
describe('daily run cap: 50 per hashed IP per day', () => {
  const KEY = 'sk-ant-api03-' + 'C'.repeat(60);
  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  function intakeWithCounter() {
    const store = new Map(), counts = new Map(), queue = [];
    let n = 0;
    const handler = createIntake({
      env: { IP_SALT: 'salt', PROXY_SECRET_SHA256: sha('proxy-secret') },                          // no DAILY_CAP: the default
      put: async (k, b) => { store.set(k, b); }, get: async k => store.get(k) ?? null, list: async () => [],
      send: async b => { queue.push(b); }, encrypt: async (p, ctx) => `ENC(${ctx.jobId})`,
      bumpQuota: async (pk, k, max) => { const c = counts.get(pk) ?? 0; if (c + k > max) return false; counts.set(pk, c + k); return true; },
      getQuota: async pk => counts.get(pk) ?? 0,
      dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }],
      uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, now: () => new Date('2026-12-04T12:00:00Z'), log: () => {},
    });
    const headers = ip => ({ 'x-mieruka-proxy': 'proxy-secret', 'x-mieruka-client-ip': ip });
    const post = (ip, stacks = ['glazyr']) => handler({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.7' } }, rawPath: '/jobs', headers: headers(ip),
      body: JSON.stringify({ url: 'https://httpbin.org/forms/post', goal: 'g', expected: { text: 't' }, stacks, provider: 'anthropic', apiKey: KEY }) });
    const quota = async ip => JSON.parse((await handler({ requestContext: { http: { method: 'GET', sourceIp: '198.51.100.7' } }, rawPath: '/quota', headers: headers(ip) })).body).quota;
    return { post, quota, store, counts, queue };
  }

  test('criterion 1: from a fresh identity, 50 runs in a day are accepted; the 51st is limit-stopped with the plain wording', async () => {
    const h = intakeWithCounter();
    for (let i = 0; i < 50; i++) expect((await h.post('203.0.113.50')).statusCode).toBe(202);
    const r = await h.post('203.0.113.50');
    expect(r.statusCode).toBe(429);
    const b = JSON.parse(r.body);
    expect(b).toMatchObject({ limitStopped: true, stoppedBy: 'per-visitor daily run cap (50 runs per day)' });
    const rec = JSON.parse(h.store.get(`receipts/${b.receipts[0].id}.json`));
    expect(rec).toMatchObject({ status: 'limit-stopped', limitStopped: true, reason: 'Stopped by the per-visitor daily run cap (50 runs per day) before the goal was reached.' });
    expect(h.queue).toHaveLength(50);                                          // the 51st was never queued
    const page = renderHostedReceipt(rec, b.receipts[0].id);
    expect(page).toContain('Stopped by the per-visitor daily run cap (50 runs per day) before the goal was reached.');
    expect(page).not.toContain('Why this run failed');
    expect(page).toContain('LIMIT-STOPPED');
    expect((await h.post('203.0.113.51')).statusCode).toBe(202);              // another visitor is unaffected
  });

  test('criterion 2: the runs-left figure is the enforced counter, before and after a run', async () => {
    const h = intakeWithCounter();
    expect(await h.quota('203.0.113.60')).toEqual({ limit: 50, used: 0, remaining: 50, day: '2026-12-04' });
    const r = JSON.parse((await h.post('203.0.113.60', ['glazyr', 'playwright'])).body);
    expect(r.quota).toEqual({ limit: 50, used: 2, remaining: 48, day: '2026-12-04' });
    expect(await h.quota('203.0.113.60')).toEqual(r.quota);
    const [pk] = [...h.counts.keys()];
    expect(h.counts.get(pk)).toBe(50 - (await h.quota('203.0.113.60')).remaining);
  });

  test('criterion 2: /run shows "N of 50 runs left today" from the counter, and updates after a run', async () => {
    let remaining = 50;
    const fetchImpl = async (url, init) => {
      if (url === '/api/quota') return { ok: true, status: 200, json: async () => ({ quota: { limit: 50, used: 50 - remaining, remaining } }) };
      if (url === '/api/jobs' && init?.method === 'POST') { remaining -= 1; return { status: 202, ok: true, json: async () => ({ queued: [{ jobId: '00000000-0000-4000-8000-000000000201', stack: 'glazyr', receiptUrl: '/receipts/00000000-0000-4000-8000-000000000201' }], quota: { limit: 50, used: 50 - remaining, remaining } }) }; }
      return { ok: true, status: 200, json: async () => ({ status: 'queued' }) };
    };
    const a = runPageScript({ storage: new Map(), fetchImpl });
    for (let i = 0; i < 4; i++) await flush();
    expect(a.dom.byId['runs-left'].textContent).toBe('50 of 50 runs left today');
    const { byId } = a.dom;
    byId.__stacks.forEach(b => { b.checked = b.value === 'glazyr'; });
    byId.url.value = 'https://httpbin.org/forms/post'; byId.goal.value = 'g'; byId.etext.value = 't'; byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    expect(byId['runs-left'].textContent).toBe('49 of 50 runs left today');
  });

  test('criterion 3: a limit-stopped run appears in no comparison or edition data', async () => {
    const limited = { kind: 'task', status: 'limit-stopped', limitStopped: true, stack: 'playwright', stoppedBy: 'per-visitor daily run cap (50 runs per day)', reason: 'Stopped by the per-visitor daily run cap (50 runs per day) before the goal was reached.',
      task: { url: 'u', goal: 'g', expected: { text: 't' } }, receipt: { winner: 'none', stacks: [{ stack: 'playwright', status: 'INVALID', tokensTotal: 0, invalidReason: 'x', success: false }] }, results: [] };
    const r = resultSummary(limited, 'x1234567');
    expect(r).toMatchObject({ verdict: 'LIMIT-STOPPED', limitStopped: true, failed: false, servedTokens: null });
    expect(r.failureHtml).toContain('Stopped by the per-visitor daily run cap (50 runs per day) before the goal was reached.');
    // an older record (status "stopped", the 5-run cap named) is a limit too
    expect(resultSummary({ ...limited, status: 'stopped', limitStopped: undefined, reason: undefined, stoppedBy: 'per-visitor daily run cap (5 runs per day)' }, 'y1234567').limitStopped).toBe(true);
    // editions never carry one
    const { editionRuns, renderEditionPage } = await import('../app/public/render-hosted.js');
    const ed = { editionId: 'e', date: '2026-12-04', runs: [
      { scenarioId: 's1', stack: 'glazyr', engine: 'legacy', status: 'done', tokensTotal: 876, success: true, receiptId: 'aaaaaaaa-1' },
      { scenarioId: 's1', stack: 'playwright', engine: 'legacy', status: 'limit-stopped', tokensTotal: null, success: false, receiptId: 'bbbbbbbb-2', note: 'per-visitor daily run cap (50 runs per day)' }] };
    expect(editionRuns(ed).map(x => x.stack)).toEqual(['glazyr']);
    expect(renderEditionPage(ed)).not.toContain('bbbbbbbb');
    // the /run comparison strip leaves it out (a one-measurement submission gets no strip at all)
    const fetchImpl = async (url, init) => {
      if (url === '/api/jobs' && init?.method === 'POST') return { status: 202, ok: true, json: async () => ({ queued: [{ jobId: 'aaaaaaaa-0000-4000-8000-000000000301', stack: 'glazyr', receiptUrl: '/receipts/aaaaaaaa-0000-4000-8000-000000000301' }, { jobId: 'aaaaaaaa-0000-4000-8000-000000000302', stack: 'playwright', receiptUrl: '/receipts/aaaaaaaa-0000-4000-8000-000000000302' }] }) };
      if (url === '/api/quota') return { ok: false, status: 404, json: async () => ({}) };
      const id = url.split('/')[3];
      if (url.endsWith('/result')) return { ok: true, status: 200, json: async () => (id.endsWith('302') ? resultSummary(limited, id) : { id, final: true, verdict: 'PASS', stack: 'glazyr', servedTokens: 695, failed: false, failureHtml: '' }) };
      return { ok: true, status: 200, json: async () => ({ status: 'done' }) };
    };
    const a = runPageScript({ storage: new Map(), fetchImpl });
    const { byId } = a.dom;
    byId.url.value = 'u'; byId.goal.value = 'g'; byId.etext.value = 't'; byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    for (let k = 0; k < 2; k++) { const t = a.timers.shift(); if (t) t(); for (let i = 0; i < 6; i++) await flush(); }
    const walk = (n, cls) => { for (const c of n.children ?? []) { if (c.className === cls) return c; const r = walk(c, cls); if (r) return r; } return null; };
    expect(walk(byId.queued, 'compare-strip')).toBeNull();
    expect(walk(byId.queued, 'run-limit').innerHTML).toContain('Stopped by the per-visitor daily run cap (50 runs per day)');
  });

  test('amendment 2026-12-06: a provider-error run (no verdict) is left out of the /run comparison strip', async () => {
    const pe = { kind: 'task', status: 'failed', stoppedBy: null, stack: 'playwright', task: { url: 'u', goal: 'g', expected: { text: 't' } },
      agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 1, modelUsage: { input: 0, output: 0 }, error: 'model API error 503: This model is currently experiencing high demand.' },
      verifier: { verdict: 'FAIL', reason: 'r', methodId: 'page-state/v2', evidence: { finalUrl: 'u', checks: [] } },
      receipt: { winner: 'none', stacks: [{ stack: 'playwright', tokensTotal: 9000, latencyMs: 1, success: false, tokensPerCorrectTask: null }] }, results: [{ stack: 'playwright', success: false, tokensTotal: 9000 }] };
    const r = resultSummary(pe, 'p1234567');
    expect(r).toMatchObject({ verdict: 'No verdict \u2014 provider error', providerError: true, failed: false, servedTokens: 9000 });
    const fetchImpl = async (url, init) => {
      if (url === '/api/jobs' && init?.method === 'POST') return { status: 202, ok: true, json: async () => ({ queued: [{ jobId: 'aaaaaaaa-0000-4000-8000-000000000401', stack: 'glazyr', receiptUrl: '/receipts/aaaaaaaa-0000-4000-8000-000000000401' }, { jobId: 'aaaaaaaa-0000-4000-8000-000000000402', stack: 'playwright', receiptUrl: '/receipts/aaaaaaaa-0000-4000-8000-000000000402' }] }) };
      if (url === '/api/quota') return { ok: false, status: 404, json: async () => ({}) };
      const id = url.split('/')[3];
      if (url.endsWith('/result')) return { ok: true, status: 200, json: async () => (id.endsWith('402') ? resultSummary(pe, id) : { id, final: true, verdict: 'PASS', stack: 'glazyr', servedTokens: 695, failed: false, failureHtml: '' }) };
      return { ok: true, status: 200, json: async () => ({ status: 'done' }) };
    };
    const a = runPageScript({ storage: new Map(), fetchImpl });
    const { byId } = a.dom;
    byId.url.value = 'u'; byId.goal.value = 'g'; byId.etext.value = 't'; byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    for (let k = 0; k < 2; k++) { const t = a.timers.shift(); if (t) t(); for (let i = 0; i < 6; i++) await flush(); }
    const walk = (n, cls) => { for (const c of n.children ?? []) { if (c.className === cls) return c; const x = walk(c, cls); if (x) return x; } return null; };
    expect(walk(byId.queued, 'compare-strip')).toBeNull();
  });

  test('the cap is 50 everywhere it is set or stated; the other guardrails are unchanged', async () => {
    const { DEFAULT_DAILY_CAP } = await import('../infra/api/intake.mjs');
    const { RUNS_PER_DAY } = await import('../app/public/render-hosted.js');
    expect(DEFAULT_DAILY_CAP).toBe(50);
    expect(RUNS_PER_DAY).toBe(DEFAULT_DAILY_CAP);
    expect(fs.readFileSync(path.join(ROOT, 'infra', 'api.yaml'), 'utf8')).toMatch(/DailyRunCap: \{ Type: Number, Default: 50 \}/);
    expect(fs.readFileSync(path.join(ROOT, 'infra', 'deploy-api.mjs'), 'utf8')).toMatch(/`DailyRunCap=\$\{DEFAULT_DAILY_CAP\}`/);
    expect(renderRunPage()).toContain('50 runs per visitor per day');
    const sup = fs.readFileSync(path.join(ROOT, 'infra', 'box', 'supervisor.mjs'), 'utf8');
    expect(sup).toMatch(/task:\s+\{ wallClockMs: 10 \* 60_000, tokens: 200_000, maxTurns: 40 \}/);
    expect(fs.readFileSync(path.join(ROOT, 'infra', 'compute.yaml'), 'utf8')).toMatch(/MaxConcurrentBoxes:\n\s+Type: Number\n\s+Default: 2/);
  });
});

// ── expected end-state hints on /run (advice only) ─────────────────────────────────────────────
describe('expected end-state hints', () => {
  const H1 = 'The verifier searches the final page for this exact text. A short phrase exactly as it appears on the page works best \u2014 for example a title or heading.';
  const H2 = 'This text contains a URL \u2014 URLs belong in the Expected URL field below.';
  const H3 = 'This does not look like a URL. The verifier compares it against the final page\u2019s address.';
  const KEY = 'sk-ant-api03-' + 'H'.repeat(60);
  const page = (posts = []) => runPageScript({ storage: new Map(), fetchImpl: async (url, init) => {
    if (url === '/api/jobs' && init?.method === 'POST') { posts.push(JSON.parse(init.body)); return { status: 202, ok: true, json: async () => ({ queued: [{ jobId: '00000000-0000-4000-8000-000000000401', stack: 'glazyr', receiptUrl: '/receipts/00000000-0000-4000-8000-000000000401' }] }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  } });
  const type = (a, id, v) => { a.dom.byId[id].value = v; a.fire(a.dom.byId[id], 'input'); };
  const hint = (a, id) => a.dom.byId[`${id}-hint`].textContent;

  test('criterion 1: a sentence of 8+ words shows hint 1; shortening it below 8 words clears it', () => {
    const a = page();
    type(a, 'etext', 'Slow States of Collapse');
    expect(hint(a, 'etext')).toBe('');
    type(a, 'etext', 'The final page shows the book called Slow States');      // 9 words
    expect(hint(a, 'etext')).toBe(H1);
    type(a, 'etext', 'one two three four five six seven');                    // 7 words
    expect(hint(a, 'etext')).toBe('');
    type(a, 'etext', 'one two three four five six seven eight');              // exactly 8
    expect(hint(a, 'etext')).toBe(H1);
  });

  test('criterion 2: a URL in the text with the URL field empty shows hints 1 and 2; entering a URL clears hint 2 only', () => {
    const a = page();
    type(a, 'etext', 'The final URL is https://books.toscrape.com/x');
    expect(hint(a, 'etext')).toBe(`${H1} ${H2}`);
    type(a, 'eurl', 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html');
    expect(hint(a, 'etext')).toBe(H1);
    expect(hint(a, 'eurl')).toBe('');
    type(a, 'etext', 'see http://a.test');                                    // http:// triggers too, even when short
    expect(hint(a, 'etext')).toBe(H1);
  });

  test('criterion 3: non-URL text in the URL field shows hint 3; fixing it to start with https:// clears it', () => {
    const a = page();
    type(a, 'eurl', 'books.toscrape.com/catalogue/x');
    expect(hint(a, 'eurl')).toBe(H3);
    type(a, 'eurl', 'https://books.toscrape.com/catalogue/x');
    expect(hint(a, 'eurl')).toBe('');
    type(a, 'eurl', '');
    expect(hint(a, 'eurl')).toBe('');
  });

  test('criterion 4: submission is never blocked by any hint', async () => {
    const posts = [];
    const a = page(posts);
    const { byId } = a.dom;
    byId.url.value = 'https://books.toscrape.com/'; byId.goal.value = 'g'; byId.key.value = KEY;
    type(a, 'etext', 'The final URL is https://books.toscrape.com/x and its page shows Slow States of Collapse');
    type(a, 'eurl', 'not a url');
    expect(hint(a, 'etext')).not.toBe(''); expect(hint(a, 'eurl')).not.toBe('');
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    expect(posts).toHaveLength(1);
    expect(posts[0].expected).toEqual({ text: 'The final URL is https://books.toscrape.com/x and its page shows Slow States of Collapse', url: 'not a url' });
  });

  test('the hints sit under their fields in the field-note style, and the page runs the tested function', async () => {
    const { expectedHints } = await import('../app/public/render-hosted.js');
    const html = renderRunPage();
    expect(html).toMatch(/<input id="etext"[^>]*><span id="etext-hint" class="cell-sub" aria-live="polite"><\/span><\/div>/);
    expect(html).toMatch(/<input id="eurl"[^>]*><span id="eurl-hint" class="cell-sub" aria-live="polite"><\/span><\/div>/);
    expect(html).toContain(`var expectedHints = ${expectedHints.toString()};`);
    expect(expectedHints('a b c', 'HTTPS://x.test')).toEqual({ text: '', url: '' });
  });
});

// ── model selector and the Google (Gemini) provider ────────────────────────────────────────────
describe('model selector and Gemini', () => {
  const KEY = 'sk-ant-api03-' + 'M'.repeat(60);
  const GKEY = 'AIza' + 'G'.repeat(35);
  let P;
  beforeAll(async () => { P = await import('../harness/hosted/providers.js'); });
  const pagePosts = () => {
    const posts = [];
    const fetchImpl = async (url, init) => {
      if (url === '/api/models') return { ok: true, status: 200, json: async () => P.publicModelList() };
      if (url === '/api/jobs' && init?.method === 'POST') { posts.push(JSON.parse(init.body)); return { status: 202, ok: true, json: async () => ({ queued: [{ jobId: '00000000-0000-4000-8000-000000000501', stack: 'glazyr', receiptUrl: '/receipts/00000000-0000-4000-8000-000000000501' }] }) }; }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    return { posts, fetchImpl };
  };
  const options = sel => sel.children.filter(c => c.tagName === 'option').map(o => [o.value, o.textContent]);
  const fill = byId => { byId.url.value = 'https://httpbin.org/forms/post'; byId.goal.value = 'g'; byId.etext.value = 't'; };

  test('the config map: provider \u2192 [{ id, label }], first entry the default; the page names no model itself', () => {
    expect(P.PROVIDERS).toEqual(['anthropic', 'openai', 'google']);
    for (const p of P.PROVIDERS) { expect(P.MODELS[p].length).toBeGreaterThanOrEqual(2); expect(P.DEFAULT_MODELS[p]).toBe(P.MODELS[p][0].id); }
    expect(P.DEFAULT_MODELS).toEqual({ anthropic: 'claude-sonnet-5-5', openai: 'gpt-4.1-mini', google: 'gemini-3.5-flash' });   // the two existing defaults unchanged
    const html = renderRunPage();
    for (const p of P.PROVIDERS) for (const m of P.MODELS[p]) { expect(html).not.toContain(m.id); expect(html).not.toContain(m.label); }
    expect(html).toContain('<option value="google">Google (Gemini)</option>');
    // the public list carries ids and labels only, never the per-model request settings
    expect(JSON.stringify(P.publicModelList())).not.toMatch(/maxTokens|reasoning_effort|thinking/);
  });

  test('criterion 2: choosing a model, then switching provider, updates the model list before submission', async () => {
    const { posts, fetchImpl } = pagePosts();
    const a = runPageScript({ storage: new Map(), fetchImpl });
    for (let i = 0; i < 6; i++) await flush();
    const { byId } = a.dom;
    byId.provider.value = 'anthropic'; a.fire(byId.provider, 'change');
    expect(options(byId.model)).toEqual([['', 'Default \u2014 Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-opus-5-5', 'Claude Opus 5.5']]);
    byId.model.value = 'claude-haiku-5-5'; a.fire(byId.model, 'change');
    byId.provider.value = 'google'; a.fire(byId.provider, 'change');
    expect(options(byId.model)).toEqual([['', 'Default \u2014 Gemini 3.5 Flash'], ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro (preview)']]);
    expect(byId.model.value).toBe('');                                         // the Anthropic choice does not carry over
    byId.model.value = 'gemini-3.1-pro-preview';
    fill(byId); byId.key.value = GKEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    expect(posts[0]).toMatchObject({ provider: 'google', model: 'gemini-3.1-pro-preview' });
  });

  test('criterion 6: submitting without touching the model select sends no model (the provider default, as before)', async () => {
    const { posts, fetchImpl } = pagePosts();
    const a = runPageScript({ storage: new Map(), fetchImpl });
    for (let i = 0; i < 6; i++) await flush();
    const { byId } = a.dom;
    fill(byId); byId.key.value = KEY;
    a.fire(byId.task, 'submit');
    for (let i = 0; i < 6; i++) await flush();
    expect(posts[0]).not.toHaveProperty('model');
    expect(posts[0].provider).toBe('anthropic');
  });

  test('criterion 6: no model means the provider default, and the default request bodies are exactly as before', async () => {
    expect(P.resolveModel('anthropic', undefined)).toEqual({ model: 'claude-sonnet-5-5' });
    expect(P.resolveModel('openai', '')).toEqual({ model: 'gpt-4.1-mini' });
    const sent = [];
    const fetchImpl = async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { ok: true, text: async () => JSON.stringify(url.includes('anthropic') ? { content: [], usage: {} } : { choices: [{ message: {} }], usage: {} }) }; };
    const common = { system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'read', description: 'd', parameters: { type: 'object', properties: {} } }], fetchImpl };
    await P.callModel({ provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: KEY, ...common });
    await P.callModel({ provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-' + 'o'.repeat(40), ...common });
    expect(Object.keys(sent[0].body).sort()).toEqual(['max_tokens', 'messages', 'model', 'system', 'tools']);
    expect(sent[0].body.max_tokens).toBe(1024);
    expect(Object.keys(sent[1].body).sort()).toEqual(['max_tokens', 'messages', 'model', 'tools']);
    expect(sent[1].body.max_tokens).toBe(1024);
  });

  test('criterion 3: a model that does not belong to the chosen provider is refused, and no run is created', async () => {
    const store = new Map(), queue = [];
    const h = createIntake({ env: { IP_SALT: 's' }, put: async (k, b) => { store.set(k, b); }, get: async k => store.get(k) ?? null, list: async () => [], send: async b => { queue.push(b); }, encrypt: async () => 'E',
      bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
    const post = body => h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.9' } }, rawPath: '/jobs', headers: {}, body: JSON.stringify({ url: 'https://httpbin.org/forms/post', goal: 'g', expected: { text: 't' }, stacks: ['glazyr'], ...body }) });
    for (const [provider, apiKey, model] of [['anthropic', KEY, 'gemini-3.5-flash'], ['google', GKEY, 'claude-haiku-5-5'], ['openai', 'sk-' + 'o'.repeat(40), 'gpt-unknown']]) {
      const r = await post({ provider, apiKey, model });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).error).toMatch(new RegExp(`^model "${model}" is not offered for provider ${provider} \\(offered: `));
    }
    expect(queue).toHaveLength(0);
    expect([...store.keys()]).toEqual([]);                                     // no job record, no receipt
    expect((await post({ provider: 'google', apiKey: GKEY, model: 'gemini-3.1-pro-preview' })).statusCode).toBe(202);
    expect(JSON.parse(queue[0])).toMatchObject({ provider: 'google', model: 'gemini-3.1-pro-preview' });
    const models = JSON.parse((await h({ requestContext: { http: { method: 'GET' } }, rawPath: '/models', headers: {} })).body);
    expect(models).toEqual(P.publicModelList());
  });

  test('Gemini: the key in a header (never the URL), function calls and results mapped, tokens from usageMetadata', async () => {
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, text: async () => JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'Opening it.' }, { functionCall: { name: 'navigate', args: { url: 'https://a.test/' } }, thoughtSignature: 'sig' }] } }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 12 } }) };
    };
    const tools = [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } }, { name: 'navigate', description: 'n', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } }];
    const r = await P.callModel({ provider: 'google', model: 'gemini-3.5-flash', apiKey: GKEY, system: 'sys', messages: [{ role: 'user', content: 'start' }], tools, fetchImpl });
    expect(sent[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
    expect(sent[0].url).not.toContain(GKEY);
    expect(sent[0].headers['x-goog-api-key']).toBe(GKEY);
    expect(sent[0].body.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
    expect(sent[0].body.tools[0].functionDeclarations).toEqual([{ name: 'read', description: 'r' }, tools[1]]);
    expect(sent[0].body.generationConfig).toEqual({ maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'low' } });
    expect(r.text).toBe('Opening it.');
    expect(r.toolCalls).toEqual([{ id: 'navigate#0', name: 'navigate', input: { url: 'https://a.test/' } }]);
    expect(r.usage).toEqual({ input: 120, output: 42 });
    // the next turn: the model turn sent back as returned, then the function response by name
    const next = P.geminiContents([{ role: 'user', content: 'start' }, r.assistant, { role: 'tool', id: 'navigate#0', content: 'page' }, { role: 'tool', id: 'read#1', content: 'more' }]);
    expect(next[1]).toEqual({ role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'Opening it.' }, { functionCall: { name: 'navigate', args: { url: 'https://a.test/' } }, thoughtSignature: 'sig' }] });
    expect(next[2]).toEqual({ role: 'user', parts: [{ functionResponse: { name: 'navigate', response: { content: 'page' } } }, { functionResponse: { name: 'read', response: { content: 'more' } } }] });
  });

  test('criterion 5: a rejected key or model fails with the provider\u2019s reason, and nothing is substituted', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body).model ?? url); return { ok: false, status: 400, text: async () => JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }) }; };
    await expect(P.callModel({ provider: 'google', model: 'gemini-3.1-pro-preview', apiKey: GKEY, system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], fetchImpl }))
      .rejects.toThrow('model API error 400: API key not valid. Please pass a valid API key.');
    expect(calls).toHaveLength(1);                                             // one call, to the chosen model only
    expect(calls[0]).toContain('gemini-3.1-pro-preview');
    // in the agent loop the reason becomes the run's error (the receipt's "Why this run failed"), the model unchanged
    const { runTaskAgent } = await import('../harness/hosted/agent.js');
    const { createCounter } = await import('../harness/counter.js');
    const counter = createCounter();
    const session = { navigate: async () => 'nav', read: async () => { counter.recordCdp('{}', 'page', 'read', Date.now()); return 'page'; } };
    const out = await runTaskAgent({ session, counter, provider: 'google', model: 'gemini-3.1-pro-preview', apiKey: GKEY, goal: 'g', startUrl: 'https://a.test/', caps: { tokens: 1e6, wallClockMs: 1e6, maxTurns: 5 },
      callModelImpl: p => P.callModel({ ...p, fetchImpl }) });
    expect(out.error).toBe('model API error 400: API key not valid. Please pass a valid API key.');
    expect(fs.readFileSync(path.join(ROOT, 'harness', 'hosted', 'run-task.js'), 'utf8')).toMatch(/provider: job\.provider, model: job\.model/);
  });

  test('the runner box may reach the Gemini API; keys are checked by provider at intake', () => {
    expect(P.MODEL_API_HOSTS.google).toBe('generativelanguage.googleapis.com');
    expect(P.keyShapeProblem('google', GKEY)).toBeNull();
    expect(P.keyShapeProblem('google', KEY)).toMatch(/Gemini API key/);
    expect(P.keyShapeProblem('anthropic', GKEY)).toMatch(/sk-ant-/);
  });

  test('the key note and the privacy policy name the three providers', async () => {
    expect(renderRunPage()).toContain('Your Anthropic, OpenAI, or Google API key, for the provider chosen above.');
    const { PRIVACY_POLICY } = await import('../app/public/render.js');
    expect(PRIVACY_POLICY.map(x => x[1]).join(' ')).toContain('You enter your own Anthropic, OpenAI, or Google API key to pay for your run.');
  });
});

test('the pending page and receipt pages carry no write path other than the status poll', () => {
  const html = renderHostedPending({ status: 'running', stack: 'glazyr' }, '11111111-2222-4333-8444-555555555555');
  expect((html.match(/fetch\(/g) || []).length).toBe(1);
  expect(html).toContain("fetch('/api/jobs/' + encodeURIComponent(id), { cache: 'no-store' })");
  expect(html).not.toMatch(/method: 'POST'/);
});
