/**
 * browser-use.test.js — the Browser Use stack (native adapter): accounting in the harness's units, the cap stop
 * recorded by the adapter (never Browser Use's "completed"), the served-token disclosure, the key kept out of the
 * adapter's environment, and a receipt the same shape as every stack's.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { createCounter, countTokens, freeEncoder } from '../harness/counter.js';
import { recordBrowserUse, runAdapter, SERVED_DISCLOSURE, STACK_ID } from '../harness/hosted/browser-use.js';
import { runTask, TASK_STACKS } from '../harness/hosted/run-task.js';
import { renderHostedReceipt, renderRunPage, resultSummary, BROWSER_USE_DISCLOSURE } from '../app/public/render-hosted.js';
import { stackLabel, BROWSER_USE_LISTED } from '../app/public/data.js';
import crypto from 'crypto';
import { createIntake, TASK_STACKS as INTAKE_STACKS, BROWSER_USE_LISTED as INTAKE_LISTED, UNLISTED_PROBLEM } from '../infra/api/intake.mjs';

afterAll(() => freeEncoder());
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };
const KEY = 'AIza' + 'K'.repeat(35);

// the shape browser_use_adapter.py writes (taken from the spike's books run)
const adapterDoc = (over = {}) => ({
  adapter: 'browser_use_adapter', browserUse: '1.0.9', provider: 'google', model: 'gemini-3.5-flash', status: 'completed', agentSuccess: true, steps: 3,
  claim: 'Recorded the six books and ended on the sixth.',
  modelCalls: [{ input: 2055, output: 351 }, { input: 3048, output: 248 }, { input: 3618, output: 327 }],
  toolCalls: [
    { tool: 'python', args: JSON.stringify({ code: "new_tab('https://books.toscrape.com/')\nprint(page_info())" }), text: "{'url': 'https://books.toscrape.com/', 'title': 'All products'}", images: 0, imageBytes: 0, durationMs: 1200 },
    { tool: 'python', args: JSON.stringify({ code: 'screenshot()' }), text: '(no output)', images: 1, imageBytes: 48213, durationMs: 300 },
    { tool: 'finish_from_repl', args: JSON.stringify({ expression: 'result', success: true }), text: 'Final result processed.', images: 0, imageBytes: 0, durationMs: 5 },
  ],
  stoppedBy: null,
  pageState: { url: 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html', text: 'Slow States of Collapse: Poems £57.31 In stock' },
  capChecks: [{ request: 1, modelTokens: 0, servedTokens: 0 }],
  ...over,
});
const job = (over = {}) => ({ jobId: 'job-bu-1', stack: 'browser-use', url: 'https://books.toscrape.com/catalogue/category/books/poetry_23/index.html', goal: 'g', provider: 'google', model: 'gemini-3.5-flash',
  expected: { text: 'Slow States of Collapse', url: 'https://books.toscrape.com/catalogue/slow-states-of-collapse-poems_960/index.html' }, caps: CAPS, ...over });

describe('accounting: the harness units, from the transcript', () => {
  test('served tokens: tool + arguments in, returned text out, cl100k (the harness counter); screenshots as count and size only', () => {
    const served = createCounter();
    const doc = adapterDoc();
    const r = recordBrowserUse(doc, served, CAPS);
    const actions = served.getActions();
    expect(actions.map(a => a.tool)).toEqual(['python', 'python', 'finish_from_repl']);
    doc.toolCalls.forEach((t, i) => {
      expect(actions[i].tokensIn).toBe(countTokens(`${t.tool} ${t.args}`));
      expect(actions[i].tokensOut).toBe(countTokens(t.text));                 // the screenshot adds no tokens
    });
    expect(served.getTotals().tokensTotal).toBe(actions.reduce((a, x) => a + x.tokensIn + x.tokensOut, 0));
    expect(r.facts.screenshots).toEqual({ count: 1, bytes: 48213 });
    expect(r.facts.servedDisclosure).toBe(SERVED_DISCLOSURE);
  });
  test('model tokens: each call\u2019s provider usage, summed', () => {
    const r = recordBrowserUse(adapterDoc(), createCounter(), CAPS);
    expect(r.agent.modelUsage).toEqual({ input: 2055 + 3048 + 3618, output: 351 + 248 + 327 });
    expect(r.agent.turns).toBe(3);
    expect(r.facts.modelCalls).toEqual([{ input: 2055, output: 351 }, { input: 3048, output: 248 }, { input: 3618, output: 327 }]);
  });
});

describe('caps: the adapter records the stop; Browser Use\u2019s "completed" is never passed on', () => {
  test('a token-cap stop becomes the run\u2019s stoppedBy, not an error, and the run is not a success', async () => {
    const doc = adapterDoc({ status: 'error', error: 'CapReached: token cap (200,000 tokens) reached: 200412 model tokens', stoppedBy: 'token cap (200,000 tokens)' });
    const out = await runTask(job(), KEY, { runBrowserUse: async ({ served }) => recordBrowserUse(doc, served, CAPS) });
    expect(out.stoppedBy).toBe('token cap (200,000 tokens)');
    expect(out.agent.error).toBeNull();
    expect(out.result.success).toBe(false);
    // the supervisor's rule: stoppedBy -> status "stopped"
    const sup = fs.readFileSync(path.join(ROOT, 'infra', 'box', 'supervisor.mjs'), 'utf8');
    expect(sup).toMatch(/status: stoppedBy \? 'stopped' : doc\.agent\?\.error \? 'failed' : 'done'/);
  });
  test('a run Browser Use labels "completed" after its last allowed step is recorded as stopped by the turn cap', async () => {
    const doc = adapterDoc({ status: 'completed', steps: 40, stoppedBy: 'turn cap (40 model calls)' });
    const out = await runTask(job(), KEY, { runBrowserUse: async ({ served }) => recordBrowserUse(doc, served, CAPS) });
    expect(out.stoppedBy).toBe('turn cap (40 model calls)');
    expect(out.result.success).toBe(false);
    expect(out.browserUse.status).toBe('completed');                           // Browser Use's own label, kept as a fact only
  });
  const python = (() => { for (const p of ['python3', 'python']) { try { execFileSync(p, ['--version'], { stdio: 'ignore' }); return p; } catch { /* next */ } } return null; })();
  (python ? test : test.skip)('the adapter\u2019s stop rule (Python): completed at max_steps, max_steps, timeout and cap errors are caps; a normal finish is not', () => {
    const code = [
      'import importlib.util, json, sys, types',
      `spec = importlib.util.spec_from_file_location('a', ${JSON.stringify(path.join(ROOT, 'harness', 'hosted', 'browser_use_adapter.py'))})`,
      'a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)',
      'R = lambda status, steps, error=None: types.SimpleNamespace(status=status, steps=steps, error=error)',
      'out = [a.stopped_by(R("completed", 40), 40, 570, None), a.stopped_by(R("max_steps", 12), 40, 570, None), a.stopped_by(R("timeout", 7), 40, 570, None),',
      '       a.stopped_by(R("error", 2, "CapReached: token cap (200,000 tokens) reached: 200412 served tokens"), 40, 570, None),',
      '       a.stopped_by(R("error", 2, "CapReached: turn cap (40 model calls) reached: 40 model calls"), 40, 570, None),',
      '       a.stopped_by(None, 40, 570, a.CapReached("token cap (200,000 tokens)", "x")), a.stopped_by(R("completed", 7), 40, 570, None), a.stopped_by(R("error", 1, "ModelHTTPError: 400"), 40, 570, None)]',
      'print(json.dumps(out))',
    ].join('\n');
    const out = JSON.parse(execFileSync(python, ['-c', code], { encoding: 'utf8' }));
    expect(out).toEqual(['turn cap (40 model calls)', 'turn cap (40 model calls)', 'wall-clock cap (10 min)', 'token cap (200,000 tokens)', 'turn cap (40 model calls)', 'token cap (200,000 tokens)', null, null]);
  });
  test('the adapter checks model and served tokens, and the call count, before every request; telemetry is off before import', () => {
    const src = fs.readFileSync(path.join(ROOT, 'harness', 'hosted', 'browser_use_adapter.py'), 'utf8');
    expect(src.indexOf("os.environ['ANONYMIZED_TELEMETRY'] = 'false'")).toBeLessThan(src.indexOf('import browser_use'));
    const req = src.slice(src.indexOf('async def request('), src.indexOf('state[\'requests\'] += 1'));
    expect(req).toMatch(/if used > cap_tokens:/);
    expect(req).toMatch(/if served > cap_tokens:/);
    expect(req).toMatch(/if state\['requests'\] >= max_turns:/);
    expect(src).toMatch(/agent\.run\(max_steps=max_turns, timeout=timeout_s\)/);
    expect(src).toMatch(/Browser\(cdp_url=f'http:\/\/127\.0\.0\.1:\{port\}', keep_alive=True\)/);     // a local browser, never the cloud one
    expect(src).toMatch(/judge=False/);
    expect(src).not.toMatch(/ChatBrowserUse|use_cloud=True|Browser\(\)/);
  });
  test('a run Browser Use cannot finish is a normal FAIL receipt with the reason', async () => {
    const doc = adapterDoc({ status: 'error', error: "ModelHTTPError: status_code: 400, body: {'error': {'message': 'API key not valid.'}}", toolCalls: [], modelCalls: [], pageState: { url: 'about:blank', text: '' } });
    const out = await runTask(job(), KEY, { runBrowserUse: async ({ served }) => recordBrowserUse(doc, served, CAPS) });
    expect(out.result.success).toBe(false);
    expect(out.agent.error).toMatch(/API key not valid/);
    expect(out.verifier.verdict).toBe('FAIL');
    expect(out.stoppedBy).toBeNull();
  });
});

describe('the key and the environment', () => {
  test('the key reaches the adapter on stdin only; its environment has telemetry off and no key; it runs from its own directory', async () => {
    let seen;
    const spawnImpl = (cmd, args, opts) => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter(); child.stdout = new EventEmitter();
      child.stdin = { end: data => {
        seen = { cmd, args, opts, stdin: JSON.parse(data) };
        fs.writeFileSync(args[1], JSON.stringify(adapterDoc()));
        setImmediate(() => child.emit('close', 0));
      } };
      child.kill = () => {};
      return child;
    };
    const doc = await runAdapter({ url: 'u', goal: 'g', provider: 'google', model: 'gemini-3.5-flash', caps: CAPS, chromiumPath: '/c', apiKey: KEY }, { timeoutMs: 1000, spawnImpl, python: '/opt/mieruka/bu/bin/python', cwd: '/opt/mieruka/bu-run' });
    expect(seen.opts.cwd).toBe('/opt/mieruka/bu-run');
    expect(seen.opts.env.ANONYMIZED_TELEMETRY).toBe('false');
    expect(JSON.stringify(seen.opts.env)).not.toContain(KEY);
    expect(seen.args.join(' ')).not.toContain(KEY);
    expect(seen.stdin.apiKey).toBe(KEY);
    expect(JSON.stringify(doc)).not.toContain(KEY);
  });
  test('the box image installs the pinned package with an empty .env run directory and an offline tokenizer cache', () => {
    const sh = fs.readFileSync(path.join(ROOT, 'infra', 'box', 'build.sh'), 'utf8');
    expect(sh).toMatch(/^BU_VERSION='1\.0\.9'$/m);
    expect(sh).toMatch(/"browser-use\[google,anthropic\]==\$\{BU_VERSION\}"/);
    expect(sh).toMatch(/^: > \/opt\/mieruka\/bu-run\/\.env$/m);
    expect(sh).toMatch(/TIKTOKEN_CACHE_DIR=\/opt\/mieruka\/bu\/tiktoken/);
    expect(sh).toMatch(/unshare -n setpriv --reuid=runner/);
  });
});

describe('listing, receipt shape and the disclosure', () => {
  test('Browser Use is a stack at intake and in the task runner, labelled "Browser Use"; unlisted on /run until its image passes acceptance', () => {
    expect(TASK_STACKS).toContain(STACK_ID);
    expect(INTAKE_STACKS).toContain(STACK_ID);
    expect(stackLabel('browser-use')).toBe('Browser Use');
    expect(BROWSER_USE_LISTED).toBe(INTAKE_LISTED);   // the page and the intake agree
    const box = '<label><input type="checkbox" name="stack" value="browser-use"> Browser Use</label>';
    if (BROWSER_USE_LISTED) expect(renderRunPage()).toContain(box); else expect(renderRunPage()).not.toContain('value="browser-use"');
  });
  test('while unlisted, a visitor request for Browser Use is refused and nothing is queued', async () => {
    if (INTAKE_LISTED) return;
    const queue = [];
    const h = createIntake({ env: { IP_SALT: 's', OPERATOR_TOKEN_SHA256: crypto.createHash('sha256').update('op').digest('hex') }, put: async () => {}, get: async () => null, list: async () => [], send: async b => { queue.push(b); }, encrypt: async () => 'E',
      bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
    const body = JSON.stringify({ url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, stacks: ['glazyr', 'browser-use'], provider: 'google', apiKey: KEY });
    for (const headers of [{}, { 'x-mieruka-operator': 'wrong' }]) {
      const r = await h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.20' } }, rawPath: '/jobs', headers, body });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).error).toBe(UNLISTED_PROBLEM);
    }
    expect(queue).toHaveLength(0);
  });
  test('only Browser Use checked queues exactly one Browser Use run (an operator launch while unlisted)', async () => {
    const queue = [];
    const h = createIntake({ env: { IP_SALT: 's', OPERATOR_TOKEN_SHA256: crypto.createHash('sha256').update('op').digest('hex') }, put: async () => {}, get: async () => null, list: async () => [], send: async b => { queue.push(JSON.parse(b)); }, encrypt: async () => 'E',
      bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
    const r = await h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.20' } }, rawPath: '/jobs', headers: { 'x-mieruka-operator': 'op' },
      body: JSON.stringify({ url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, stacks: ['browser-use'], provider: 'google', apiKey: KEY, model: 'gemini-3.5-flash' }) });
    expect(r.statusCode).toBe(202);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ kind: 'task', stack: 'browser-use', provider: 'google' });
  });
  test('the receipt has the same shape as every stack\u2019s, names Browser Use and the model, and carries the disclosure', async () => {
    const out = await runTask(job(), KEY, { runBrowserUse: async ({ served }) => recordBrowserUse(adapterDoc(), served, CAPS) });
    expect(Object.keys(out).sort()).toEqual(['agent', 'browserUse', 'result', 'stoppedBy', 'task', 'verifier']);
    expect(Object.keys(out.result).sort()).toEqual(['actions', 'latencyMs', 'model', 'runId', 'scenarioId', 'stack', 'success', 'tokensIn', 'tokensOut', 'tokensTotal']);
    expect(out.result).toMatchObject({ stack: 'browser-use', model: 'gemini-3.5-flash', success: true });
    expect(out.verifier).toMatchObject({ verdict: 'PASS', methodId: 'page-state/v2' });
    const rec = { kind: 'task', status: 'done', stack: 'browser-use', task: out.task, agent: out.agent, verifier: out.verifier, browserUse: out.browserUse, results: [out.result],
      receipt: { stacks: [{ stack: 'browser-use', tokensTotal: out.result.tokensTotal, latencyMs: out.result.latencyMs, success: true }] } };
    const html = renderHostedReceipt(rec, 'job-bu-1');
    expect(html).toContain('<span><strong>Stack:</strong> Browser Use</span>');
    expect(html).toContain('gemini-3.5-flash');
    expect(html).toContain(BROWSER_USE_DISCLOSURE.replace(/'/g, '&#39;'));
    expect(html).toContain('Screenshots the agent took: 1 (48,213 bytes)');
    const sum = resultSummary(rec, 'job-bu-1');
    expect(sum).toMatchObject({ verdict: 'PASS', stack: 'browser-use', servedTokens: out.result.tokensTotal, modelTokens: { input: 8721, output: 926 }, servedNote: BROWSER_USE_DISCLOSURE });
    expect(BROWSER_USE_DISCLOSURE).toBe(SERVED_DISCLOSURE);
    expect(BROWSER_USE_DISCLOSURE).toBe('Browser Use\u2019s model writes code and reads what the code prints \u2014 its served tokens are printed output, not a page representation.');
  });
  test('the /run comparison strip carries the disclosure when a Browser Use figure is in it', () => {
    const html = renderRunPage();
    expect(html).toMatch(/var notes = done\.filter\(function \(r\) \{ return r\.result\.servedNote; \}\)/);
    expect(html).toMatch(/if \(res\.servedNote\) dl\.appendChild\(el\('p', 'cell-sub served-note', res\.servedNote\)\)/);
  });
});
