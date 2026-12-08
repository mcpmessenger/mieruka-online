// Amendment 2026-12-06: provider errors have no verdict; a bounded, recorded retry of 429/503 model calls.
import fs from 'fs';
import { createCounter, freeEncoder } from '../harness/counter.js';
import { withProviderRetry, isProviderErrorText, PROVIDER_ERROR_RE as HARNESS_RE, RETRY_DELAYS_MS, NO_VERDICT, NO_VERDICT_LABEL as HARNESS_LABEL } from '../harness/hosted/providers.js';
import { runTaskAgent } from '../harness/hosted/agent.js';
import { runTask } from '../harness/hosted/run-task.js';
import { clientModel } from '../harness/hosted/stagehand.js';
import { renderHostedReceipt, resultSummary, runFailed, isProviderError, PROVIDER_ERROR_RE, NO_VERDICT_LABEL } from '../app/public/render-hosted.js';

afterAll(() => freeEncoder());
const KEY = 'AIza' + 'R'.repeat(35);
const CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };
const providerErr = status => Object.assign(new Error(`model API error ${status}: This model is currently experiencing high demand.`), { status });
const finish = { text: '', toolCalls: [{ id: 'f1', name: 'finish', input: { summary: 'done' } }], usage: { input: 100, output: 10 }, stop: 'STOP', assistant: { role: 'assistant', raw: {} } };
const session = () => ({ navigate: async () => 'page', read: async () => 'page', click: async () => 'ok', type: async () => 'ok', submit: async () => 'ok' });
const clock = () => { let t = 0; return { now: () => t, sleep: async ms => { t += ms; } }; };

describe('the shared rule', () => {
  test('the harness and the site use the same rule and label', () => {
    expect(PROVIDER_ERROR_RE.source).toBe(HARNESS_RE.source);
    expect(NO_VERDICT_LABEL).toBe(HARNESS_LABEL);
    expect(NO_VERDICT_LABEL).toBe('No verdict \u2014 provider error');
    for (const s of ['model API error 429: quota', 'model API error 503: high demand', 'model API error 500: x', 'model API error 502: x', 'model API error 504: x', 'model API unreachable: fetch failed']) expect(isProviderErrorText(s)).toBe(true);
    for (const s of ['model API error 400: bad request', 'model API error 401: key', 'model API error 403: x', 'the click failed', '', null]) expect(isProviderErrorText(s)).toBe(false);
  });
});

describe('withProviderRetry', () => {
  test('429 and 503 are retried after 15, 30, 60 and 120 s, each retry recorded; then the error is thrown', async () => {
    const waits = [], rec = [];
    let n = 0;
    await expect(withProviderRetry(async () => { n++; throw providerErr(n % 2 ? 503 : 429); }, { sleep: async ms => { waits.push(ms); }, record: x => rec.push(x) })).rejects.toMatchObject({ status: 503 });   // the 5th attempt's error
    expect(n).toBe(5);   // the call and 4 retries
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000]);
    expect(RETRY_DELAYS_MS).toEqual(waits);
    expect(rec.map(r => [r.retry, r.status, r.delayMs])).toEqual([[1, 503, 15000], [2, 429, 30000], [3, 503, 60000], [4, 429, 120000]]);
    expect(rec[0].error).toMatch(/^model API error 503/);
  });
  test('other errors are not retried; a retry that would pass a cap is not made', async () => {
    let n = 0;
    await expect(withProviderRetry(async () => { n++; throw providerErr(500); }, { sleep: async () => {} })).rejects.toMatchObject({ status: 500 });
    expect(n).toBe(1);
    n = 0;
    await expect(withProviderRetry(async () => { n++; throw providerErr(503); }, { sleep: async () => {}, canRetry: ms => ms < 20_000 })).rejects.toMatchObject({ status: 503 });
    expect(n).toBe(2);   // retried after 15 s; the 30 s retry would pass the cap
  });
  test('a call that succeeds after retries returns its answer', async () => {
    let n = 0;
    await expect(withProviderRetry(async () => { if (++n < 3) throw providerErr(503); return 'ok'; }, { sleep: async () => {} })).resolves.toBe('ok');
  });
});

describe('the agent loop', () => {
  test('a 503 then success: the run goes on, both attempts count as model calls, the retry is on the record', async () => {
    const c = clock();
    let n = 0;
    const out = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: CAPS,
      callModelImpl: async () => { if (++n === 1) throw providerErr(503); return finish; }, now: c.now, sleep: c.sleep });
    expect(out).toMatchObject({ error: null, providerError: false, turns: 2, agentClaim: 'done' });
    expect(out.retries).toEqual([{ call: 1, retry: 1, errorClass: '503', status: 503, error: expect.stringMatching(/^model API error 503/), delayMs: 15000, at: expect.any(String), outcome: 'succeeded' }]);
  });
  test('retries exhausted: the run ends on the provider error, marked providerError, with 4 retries recorded', async () => {
    const c = clock();
    const out = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: CAPS,
      callModelImpl: async () => { throw providerErr(503); }, now: c.now, sleep: c.sleep });
    expect(out).toMatchObject({ providerError: true, stoppedBy: null, turns: 5 });
    expect(out.error).toMatch(/^model API error 503/);
    expect(out.retries).toHaveLength(4);
  });
  test('retries never pass the wall-clock cap or the model-call cap', async () => {
    const c = clock();
    const wall = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: { ...CAPS, wallClockMs: 60_000 },
      callModelImpl: async () => { throw providerErr(429); }, now: c.now, sleep: c.sleep });
    expect(wall.retries.map(r => r.delayMs)).toEqual([15000, 30000]);   // 15 + 30 = 45 s; another 60 s would pass 60 s
    expect(c.now()).toBeLessThan(60_000);
    const turnsCap = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: { ...CAPS, maxTurns: 2 },
      callModelImpl: async () => { throw providerErr(503); }, now: clock().now, sleep: async () => {} });
    expect(turnsCap.turns).toBe(2);
    expect(turnsCap.retries).toHaveLength(1);
    expect(turnsCap.providerError).toBe(true);
  });
  test('a non-provider error is not retried and is not a provider error', async () => {
    let n = 0;
    const out = await runTaskAgent({ session: session(), counter: createCounter({ cap: null }), provider: 'google', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://a.test/', caps: CAPS,
      callModelImpl: async () => { n++; throw Object.assign(new Error('model API error 400: bad request'), { status: 400 }); }, sleep: async () => {} });
    expect(n).toBe(1);
    expect(out).toMatchObject({ providerError: false, retries: [] });
  });
});

describe('the record written at run time', () => {
  const job = { jobId: 'job-pr-1', stack: 'cdp', url: 'https://books.toscrape.com/', goal: 'g', expected: { url: 'https://books.toscrape.com/x' }, provider: 'google', model: 'gemini-3.5-flash', caps: CAPS };
  const fakeCdp = async ({ run }) => run(session(), { page: { evaluate: async () => JSON.stringify({ url: 'https://books.toscrape.com/', text: 'x' }) } });
  test('a run that ends on a provider error is classified "No verdict — provider error" and keeps its served tokens and retries', async () => {
    const out = await runTask(job, KEY, { runCdpSession: fakeCdp, callModelImpl: async () => { throw providerErr(503); }, sleep: async () => {} });
    expect(out.classification).toBe(NO_VERDICT);
    expect(out.classificationLabel).toBe('No verdict \u2014 provider error');
    expect(out.result.success).toBe(false);
    expect(out.agent.retries).toHaveLength(4);
    expect(out.agent.retryPolicy).toEqual({ classes: ['429', '503', 'timeout-no-response'], delaysMs: [15000, 30000, 60000, 120000], requestTimeoutMs: 120000, amendments: ['2026-12-06', '2026-12-08'] });
    expect(out.agent.model).toBe('gemini-3.5-flash');
  });
  test('a run that finishes and misses the end-state is a FAIL with no classification', async () => {
    const out = await runTask(job, KEY, { runCdpSession: fakeCdp, callModelImpl: async () => finish });
    expect(out.classification).toBeUndefined();
    expect(out.verifier.verdict).toBe('FAIL');
  });
  test('Stagehand\u2019s act() model calls are retried the same way, bounded by the run\u2019s wall clock, and recorded', async () => {
    const usage = { input: 0, output: 0, calls: 0, images: 0, imageBytes: 0, retries: [] };
    let n = 0, t = 0;
    const fetchImpl = async () => (++n < 3 ? { ok: false, status: 503, text: async () => JSON.stringify({ error: { message: 'high demand' } }) }
      : { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{}' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }) });
    const m = clientModel({ provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, counter: createCounter({ cap: null }), usage, caps: CAPS, fetchImpl, deadline: 600_000, now: () => t, sleep: async ms => { t += ms; } });
    await m.generate({ messages: [], responseFormat: { type: 'json_schema', name: 'x', schema: {} } });
    expect(usage.retries.map(r => [r.actCall, r.retry, r.status, r.delayMs])).toEqual([[1, 1, 503, 15000], [1, 2, 503, 30000]]);
  });
});

describe('the site: the label comes from the record, never a rewrite', () => {
  // the shape of receipts d27ce6b4 / 46d661a5: recorded before the amendment, no classification field
  const old = { kind: 'task', status: 'failed', stoppedBy: null, stack: 'cdp', task: { url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't', url: 'https://books.toscrape.com/x' } },
    agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 1, modelUsage: { input: 0, output: 0 }, error: 'model API error 503: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' },
    verifier: { verdict: 'FAIL', reason: 'the final URL is https://books.toscrape.com/, expected https://books.toscrape.com/x', methodId: 'page-state/v2', evidence: { finalUrl: 'https://books.toscrape.com/', checks: [] } },
    results: [{ stack: 'cdp', success: false, tokensTotal: 86891 }], receipt: { stacks: [{ stack: 'cdp', tokensTotal: 86891, latencyMs: 20366, success: false, tokensPerCorrectTask: null }] } };

  test('an old provider-error receipt shows "No verdict — provider error", not FAIL, and is not a failed run', () => {
    const before = JSON.stringify(old);
    expect(isProviderError(old)).toBe(true);
    expect(runFailed(old)).toBe(false);
    const html = renderHostedReceipt(old, 'd27ce6b4');
    expect(html).toContain('<strong>Verdict:</strong> <span class="muted">No verdict \u2014 provider error</span>');
    expect(html).toContain('ended on a provider error (no verdict)');
    expect(html).not.toContain('Why this run failed');
    expect(html).not.toContain('<span class="fail">FAIL</span>');
    expect(html).toContain('86,891');   // served tokens as measured
    const s = resultSummary(old, 'd27ce6b4');
    expect(s).toMatchObject({ verdict: 'No verdict \u2014 provider error', providerError: true, failed: false, servedTokens: 86891 });
    expect(JSON.stringify(old)).toBe(before);   // rendering never changes the record
  });
  test('a new record carries the classification and its retries on the receipt', () => {
    const rec = { ...old, classification: 'no-verdict-provider-error', classificationLabel: 'No verdict \u2014 provider error',
      agent: { ...old.agent, retries: [{ call: 1, retry: 1, status: 503, error: 'model API error 503: high demand', delayMs: 15000, at: '2026-12-06T21:00:00.000Z' }], retryPolicy: { statuses: [429, 503], delaysMs: RETRY_DELAYS_MS, amendment: '2026-12-06' } } };
    const html = renderHostedReceipt(rec, 'x');
    expect(html).toContain('Provider retries used: 1 (503 \u00d71).');
    expect(html).toContain('<td>model call 1</td><td class="num">1</td><td><code>503</code></td><td>model API error 503: high demand</td><td class="num">15 s</td>');
  });
  test('a FAIL stays a FAIL: an agent that missed the end-state, a 400, a cap stop', () => {
    const missed = { ...old, status: 'done', agent: { ...old.agent, error: null } };
    expect(isProviderError(missed)).toBe(false);
    expect(resultSummary(missed, 'm').verdict).toBe('FAIL');
    const bad = { ...old, agent: { ...old.agent, error: 'model API error 400: bad request' } };
    expect(isProviderError(bad)).toBe(false);
    expect(runFailed(bad)).toBe(true);
    const capped = { ...old, status: 'stopped', stoppedBy: 'token cap (200,000 tokens)' };
    expect(isProviderError(capped)).toBe(false);
  });
  test('the amendment is documented, dated, with its rationale', () => {
    const doc = fs.readFileSync(new URL('../docs/amendments/2026-12-06-provider-retry.md', import.meta.url), 'utf8');
    expect(doc).toMatch(/\*\*Date:\*\* 2026-12-06/);
    expect(doc).toContain('d27ce6b4-b4e6-4695-b452-e36275837f07');
    expect(doc).toContain('46d661a5-c57a-4f32-870a-c554281c979a');
    expect(doc).toMatch(/Never retroactively/);
  });
});
