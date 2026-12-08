// Amendment v2 (2026-12-08): a model call that timed out with no response is retried like 429/503, recorded as its own
// class; a partial-response timeout is not retried; a provider-error ending carries full forensics on the receipt.
import fs from 'fs';
import { createCounter, freeEncoder } from '../harness/counter.js';
import { post, withProviderRetry, errorClass, isRetryable, isProviderErrorText, RETRY_CLASSES, PROVIDER_ERROR_RE as HARNESS_RE } from '../harness/hosted/providers.js';
import { runTaskAgent } from '../harness/hosted/agent.js';
import { runTask } from '../harness/hosted/run-task.js';
import { renderHostedReceipt, failureSummary, retriesUsed, PROVIDER_ERROR_RE } from '../app/public/render-hosted.js';

afterAll(() => freeEncoder());
const KEY = 'AIza' + 'T'.repeat(35);
const CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };
const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const finish = { text: '', toolCalls: [{ id: 'f1', name: 'finish', input: { summary: 'done' } }], usage: { input: 100, output: 10 }, stop: 'STOP', assistant: { role: 'assistant', raw: {} } };
const session = () => ({ navigate: async () => 'page '.repeat(50), read: async () => 'page '.repeat(50), click: async () => 'ok', type: async () => 'ok', submit: async () => 'ok' });
const clock = () => { let t = 0; return { now: () => t, sleep: async ms => { t += ms; } }; };
const cls = async p => { try { await p; return null; } catch (e) { return e; } };

describe('the retried set and the error classes', () => {
  test('the retried set is exactly {429, 503, timeout-no-response}; harness and site share one provider-error rule', () => {
    expect(RETRY_CLASSES).toEqual(['429', '503', 'timeout-no-response']);
    expect(PROVIDER_ERROR_RE.source).toBe(HARNESS_RE.source);
  });
  test('no response before the timeout: class timeout-no-response, retried, a provider error', async () => {
    const e = await cls(post(async () => { throw timeoutErr(); }, 'u', {}, {}, KEY));
    expect(errorClass(e)).toBe('timeout-no-response');
    expect(e.message).toBe('model API unreachable (timeout-no-response): The operation was aborted due to timeout');
    expect(isRetryable(e)).toBe(true);
    expect(isProviderErrorText(e.message)).toBe(true);
  });
  test('a timeout after the response had started: class timeout-partial-response, NOT retried, still a provider error', async () => {
    const e = await cls(post(async () => ({ ok: true, status: 200, text: async () => { throw timeoutErr(); } }), 'u', {}, {}, KEY));
    expect(errorClass(e)).toBe('timeout-partial-response');
    expect(e.message).toMatch(/^model API timeout after a partial response \(HTTP 200 received\)/);
    expect(isRetryable(e)).toBe(false);
    expect(isProviderErrorText(e.message)).toBe(true);
  });
  test('a connection failure is unreachable, not retried; HTTP statuses keep their own class; a 400 is not a provider error', async () => {
    const reset = await cls(post(async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); }, 'u', {}, {}, KEY));
    expect([errorClass(reset), isRetryable(reset)]).toEqual(['unreachable', false]);
    for (const [status, retried] of [[429, true], [503, true], [500, false], [502, false], [504, false]]) {
      const e = await cls(post(async () => ({ ok: false, status, text: async () => JSON.stringify({ error: { message: 'x' } }) }), 'u', {}, {}, KEY));
      expect([errorClass(e), isRetryable(e)]).toEqual([String(status), retried]);
    }
    const bad = await cls(post(async () => ({ ok: false, status: 400, text: async () => '{}' }), 'u', {}, {}, KEY));
    expect(isProviderErrorText(bad.message)).toBe(false);
  });
});

describe('retries record each class separately, with outcomes', () => {
  test('503, then no response, then 429, then success: three retries, three classes, each outcome filled in', async () => {
    const seq = [Object.assign(new Error('model API error 503: x'), { status: 503 }), Object.assign(new Error('model API unreachable (timeout-no-response): t'), { errorClass: 'timeout-no-response' }), Object.assign(new Error('model API error 429: q'), { status: 429 })];
    const rec = [];
    let n = 0;
    await expect(withProviderRetry(async () => { if (n < seq.length) throw seq[n++]; return 'ok'; }, { sleep: async () => {}, record: x => rec.push(x) })).resolves.toBe('ok');
    expect(rec.map(r => [r.retry, r.errorClass, r.status, r.delayMs, r.outcome])).toEqual([
      [1, '503', 503, 15000, 'failed: timeout-no-response'],
      [2, 'timeout-no-response', null, 30000, 'failed: 429'],
      [3, '429', 429, 60000, 'succeeded'],
    ]);
  });
});

describe('provider-error ending: forensics on the record', () => {
  test('no response on every attempt: 4 retries, then the run ends with the ending class, call, payload, elapsed time and every retry', async () => {
    const c = clock();
    const out = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: CAPS,
      callModelImpl: async () => { throw Object.assign(new Error('model API unreachable (timeout-no-response): The operation was aborted due to timeout'), { errorClass: 'timeout-no-response' }); }, now: c.now, sleep: c.sleep });
    expect(out.providerError).toBe(true);
    const f = out.providerFailure;
    expect(f).toMatchObject({ source: 'agent', call: 1, errorClass: 'timeout-no-response', attempts: 5, elapsedMs: 225_000 });   // 15 + 30 + 60 + 120 s of waiting
    expect(f.payloadTokens).toBeGreaterThan(50);
    expect(f.payloadChars).toBeGreaterThan(250);
    expect(f.retries.map(r => [r.retry, r.errorClass, r.outcome])).toEqual([[1, 'timeout-no-response', 'failed: timeout-no-response'], [2, 'timeout-no-response', 'failed: timeout-no-response'], [3, 'timeout-no-response', 'failed: timeout-no-response'], [4, 'timeout-no-response', 'failed: timeout-no-response']]);
  });
  test('a partial-response timeout ends the run at once: one attempt, no retries', async () => {
    const out = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: CAPS,
      callModelImpl: async () => { throw Object.assign(new Error('model API timeout after a partial response (HTTP 200 received): t'), { errorClass: 'timeout-partial-response' }); }, sleep: async () => { throw new Error('must not wait'); } });
    expect(out.providerFailure).toMatchObject({ errorClass: 'timeout-partial-response', attempts: 1, retries: [] });
    expect(out.retries).toEqual([]);
  });
  test('the record written at run time carries classification, providerFailure and the v2 policy', async () => {
    const job = { jobId: 'job-v2-1', stack: 'cdp', url: 'https://books.toscrape.com/', goal: 'g', expected: { url: 'https://books.toscrape.com/x' }, provider: 'google', model: 'gemini-3.5-flash', caps: CAPS };
    const fakeCdp = async ({ run }) => run(session(), { page: { evaluate: async () => JSON.stringify({ url: 'https://books.toscrape.com/', text: 'x' }) } });
    const out = await runTask(job, KEY, { runCdpSession: fakeCdp, callModelImpl: async () => { throw Object.assign(new Error('model API unreachable (timeout-no-response): t'), { errorClass: 'timeout-no-response' }); }, sleep: async () => {} });
    expect(out.classification).toBe('no-verdict-provider-error');
    expect(out.agent.providerFailure).toMatchObject({ errorClass: 'timeout-no-response', call: 1, attempts: 5 });
    expect(out.agent.retryPolicy.classes).toEqual(['429', '503', 'timeout-no-response']);
    expect(out.agent.model).toBe('gemini-3.5-flash');
  });
});

describe('receipt labelling for each outcome', () => {
  const base = { kind: 'task', stack: 'cdp', task: { url: 'https://books.toscrape.com/c', goal: 'g', expected: { text: 'Slow States of Collapse', url: 'https://books.toscrape.com/s' } },
    receipt: { stacks: [{ stack: 'cdp', tokensTotal: 9000, latencyMs: 1, success: false }] } };
  const policy = { classes: ['429', '503', 'timeout-no-response'], delaysMs: [15000, 30000, 60000, 120000], amendments: ['2026-12-06', '2026-12-08'] };
  test('PASS: the final URL, both checks found, retries used with count and class', () => {
    const rec = { ...base, status: 'done', receipt: { stacks: [{ stack: 'cdp', tokensTotal: 9000, latencyMs: 1, success: true }] },
      verifier: { verdict: 'PASS', reason: 'the final page shows the expected end-state', methodId: 'page-state/v2', evidence: { finalUrl: 'https://books.toscrape.com/s', checks: [{ kind: 'text', expected: 'Slow States of Collapse', found: true }, { kind: 'url', expected: 'https://books.toscrape.com/s', actual: 'https://books.toscrape.com/s', found: true }] } },
      agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 9, modelUsage: { input: 1, output: 1 }, retryPolicy: policy,
        retries: [{ call: 2, retry: 1, errorClass: '503', status: 503, error: 'model API error 503: x', delayMs: 15000, at: 't', outcome: 'succeeded' }, { call: 5, retry: 1, errorClass: 'timeout-no-response', status: null, error: 'model API unreachable (timeout-no-response): t', delayMs: 15000, at: 't', outcome: 'succeeded' }] } };
    const html = renderHostedReceipt(rec, 'p');
    expect(retriesUsed(rec)).toBe('2 (503 \u00d71, timeout-no-response \u00d71)');
    expect(html).toContain('<strong>Provider retries:</strong> 2 (503 \u00d71, timeout-no-response \u00d71)');
    expect(html).toContain('URL https://books.toscrape.com/s: <span class="pass">found</span> (final URL https://books.toscrape.com/s)');
    expect(html).toContain('text &quot;Slow States of Collapse&quot;: <span class="pass">found</span>');
    expect(html).toContain('<td><code>timeout-no-response</code></td>');
  });
  test('FAIL: expected vs observed, the last completed call, the agent\u2019s final action, the reason', () => {
    const rec = { ...base, status: 'done',
      verifier: { verdict: 'FAIL', reason: 'the final URL is https://books.toscrape.com/c, expected https://books.toscrape.com/s', methodId: 'page-state/v2', evidence: { finalUrl: 'https://books.toscrape.com/c', checks: [] } },
      results: [{ stack: 'cdp', success: false, tokensTotal: 9000, actions: [{ seq: 1, tool: 'Page.navigate+DOM.getDocument' }, { seq: 2, tool: 'DOM.getDocument' }, { seq: 3, tool: 'Input.dispatchMouseEvent', isError: true }] }],
      agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 3, modelUsage: { input: 1, output: 1 }, retryPolicy: policy, retries: [], claim: 'I could not find the sixth book.',
        steps: [{ tool: 'navigate', by: 'harness', args: { url: 'u' } }, { tool: 'read', by: 'harness', args: {} }, { tool: 'click', args: { target: 'Olio' }, isError: true }] } };
    const s = failureSummary(rec);
    expect(s).toContain('Why this run failed:</strong></span> the final URL is https://books.toscrape.com/c, expected https://books.toscrape.com/s');
    expect(s).toContain('<code>https://books.toscrape.com/s</code>');   // expected URL
    expect(s).toContain('<td><strong>Last completed call</strong></td><td>#2 DOM.getDocument</td>');
    expect(s).toContain('<td><strong>Agent\u2019s final action</strong></td><td>click {&quot;target&quot;:&quot;Olio&quot;} (error), then finish: I could not find the sixth book.</td>');
    expect(s).toContain('<td><strong>Provider retries used</strong></td><td>none</td>');
  });
  test('provider error: the ending class, the call, its payload size, the elapsed time, every retry with its outcome', () => {
    const rs = [1, 2, 3, 4].map(n => ({ call: 1, retry: n, errorClass: 'timeout-no-response', status: null, error: 'model API unreachable (timeout-no-response): t', delayMs: [15000, 30000, 60000, 120000][n - 1], at: 't', outcome: 'failed: timeout-no-response' }));
    const rec = { ...base, status: 'failed', classification: 'no-verdict-provider-error', classificationLabel: 'No verdict \u2014 provider error',
      verifier: { verdict: 'FAIL', reason: 'r', methodId: 'page-state/v2', evidence: { finalUrl: 'https://books.toscrape.com/c', checks: [] } },
      agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 5, modelUsage: { input: 0, output: 0 }, error: 'model API unreachable (timeout-no-response): t', retryPolicy: policy, retries: rs,
        providerFailure: { source: 'agent', call: 1, errorClass: 'timeout-no-response', error: 'model API unreachable (timeout-no-response): t', payloadTokens: 10843, payloadChars: 40210, elapsedMs: 846000, attempts: 5, retries: rs } } };
    const html = renderHostedReceipt(rec, 'e');
    expect(html).toContain('<strong>Verdict:</strong> <span class="muted">No verdict \u2014 provider error</span>');
    expect(html).toContain('<td><strong>Ending error class</strong></td><td><code>timeout-no-response</code></td>');
    expect(html).toContain('<td><strong>Ending call</strong></td><td>model call 1</td>');
    expect(html).toContain('10,843 tokens (40,210 characters) sent to the model');
    expect(html).toContain('<td><strong>Elapsed before the failure</strong></td><td>846,000 ms</td>');
    expect(html).toContain('retry 4 after 120 s (timeout-no-response): failed: timeout-no-response');
    expect(html).not.toContain('Why this run failed');
  });
  test('the v2 amendment is documented, dated, extends v1, and names the exact retried set', () => {
    const doc = fs.readFileSync(new URL('../docs/amendments/2026-12-08-timeout-retry.md', import.meta.url), 'utf8');
    expect(doc).toMatch(/\*\*Date:\*\* 2026-12-08/);
    expect(doc).toContain('2026-12-06-provider-retry.md');
    expect(doc).toContain('`{429, 503, timeout-no-response}`');
    expect(doc).toContain('826c0a02-4b78-4f09-991b-c959d1cf6c1e');
    expect(doc).toMatch(/Never retroactively/);
  });
});
