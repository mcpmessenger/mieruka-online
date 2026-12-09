// Rulings 2026-12-09 (agent-suite-v1 close-out): (a) a cap stop with zero model calls displays "Cannot attempt", reason
// from the record; (c) recorded quota errors keep their full quota text (metric + quota id). Plus: the key tier is shown
// only as the record proves it.
import { post, recordedError, quotaViolationsText, withProviderRetry } from '../harness/hosted/providers.js';
import { renderHostedReceipt, resultSummary, runFailed, renderAgentSuite, cannotAttemptReason, keyTierText } from '../app/public/render-hosted.js';

const KEY = 'AIza' + 'Z'.repeat(35);
// the recorded shape of raw CDP A4 e3f41e5d: token-cap stop, 249,112 served, zero model calls
const capped = (over = {}) => ({ kind: 'task', status: 'stopped', stoppedBy: 'token cap (200,000 tokens)', stack: 'cdp', suite: { id: 'agent-suite-v1', task: 'A4', name: 'Agent extraction', scenarioOf: 'S4', verifier: 'wiki-lead/v1' },
  task: { url: 'https://en.wikipedia.org/wiki/Plain_text', goal: 'g', expected: {} },
  agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 0, modelUsage: { input: 0, output: 0 }, error: null, steps: [{ tool: 'navigate', by: 'harness' }, { tool: 'read', by: 'harness' }], retries: [], retryPolicy: { classes: ['429', '503', 'timeout-no-response'] } },
  verifier: { verdict: 'FAIL', reason: 'the agent gave no answer (its finish summary is empty)', methodId: 'wiki-lead/v1', evidence: { finalUrl: 'https://en.wikipedia.org/wiki/Plain_text', checks: [] } },
  results: [{ stack: 'cdp', success: false, tokensTotal: 249112, actions: [] }], receipt: { stacks: [{ stack: 'cdp', tokensTotal: 249112, latencyMs: 5802, success: false, tokensPerCorrectTask: null }] }, ...over });

describe('(a) Cannot attempt: a cap stop with zero model calls', () => {
  test('raw CDP A4 shows the ruled label, not FAIL; the record is unchanged', () => {
    const rec = capped();
    const before = JSON.stringify(rec);
    const html = renderHostedReceipt(rec, 'e3f41e5d');
    expect(html).toContain('<strong>Verdict:</strong> <span class="muted">Cannot attempt \u2014 the page read exceeds the token cap before the first model call.</span>');
    expect(html).toContain('stopped by the token cap (200,000 tokens) before the first model call (cannot attempt)');
    expect(html).not.toContain('<span class="fail">FAIL</span>');
    expect(html).not.toContain('Why this run failed');
    expect(runFailed(rec)).toBe(false);
    expect(resultSummary(rec, 'e3f41e5d')).toMatchObject({ verdict: 'Cannot attempt \u2014 the page read exceeds the token cap before the first model call.', noVerdict: true, failed: false, servedTokens: 249112 });
    expect(JSON.stringify(rec)).toBe(before);
  });
  test('the rule is general, with the reason from the record; a cap stop after the agent acted stays a FAIL', () => {
    expect(cannotAttemptReason(capped({ stoppedBy: 'wall-clock cap (10 min)' }))).toBe('the wall-clock cap was reached before the first model call');
    const acted = capped({ agent: { ...capped().agent, turns: 8, modelUsage: { input: 179689, output: 284 } } });   // b85b0ec0's shape
    expect(cannotAttemptReason(acted)).toBeNull();
    expect(resultSummary(acted, 'b').verdict).toBe('FAIL');
    expect(cannotAttemptReason(capped({ stoppedBy: null }))).toBeNull();
    expect(cannotAttemptReason(capped({ stagehand: { actModelCalls: 2 } }))).toBeNull();
  });
  test('the suite table shows it and leaves it out of the tally', () => {
    const html = renderAgentSuite({ suite: 'agent-suite-v1', cells: [{ stack: 'cdp', task: 'A4', receiptId: 'c4' }] }, { c4: capped() });
    expect(html).toContain('Cannot attempt \u2014 the page read exceeds the token cap before the first model call.');
    expect(html).toContain('<strong>0 of 0</strong> passed<span class="cell-sub">1 not scored (no verdict, or cannot attempt), not counted</span>');
  });
});

describe('(c) the full quota text survives into the receipt', () => {
  const QUOTA_BODY = { error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit. \n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.5-flash\nPlease retry in 30s.',
    details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } };
  test('the 429 error text carries the metric and the quota id, and a recorded retry keeps all of it', async () => {
    let err;
    try { await post(async () => ({ ok: false, status: 429, text: async () => JSON.stringify(QUOTA_BODY) }), 'u', {}, {}, KEY); } catch (e) { err = e; }
    expect(err.message).toContain('Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests');
    expect(err.message).toContain('[quota violations: metric=generativelanguage.googleapis.com/generate_content_free_tier_requests id=GenerateRequestsPerDayPerProjectPerModel-FreeTier]');
    expect(err.message.length).toBeGreaterThan(300);
    const rec = [];
    let n = 0;
    await withProviderRetry(async () => { if (n++ === 0) throw err; return 'ok'; }, { sleep: async () => {}, record: x => rec.push(x) });
    expect(rec[0].error).toBe(err.message);   // not cut at 300
    expect(rec[0].error).toContain('id=GenerateRequestsPerDayPerProjectPerModel-FreeTier');
  });
  test('only quota errors are kept whole; any other error is still cut at 300 characters', () => {
    expect(recordedError('x'.repeat(500))).toHaveLength(300);
    const long = `model API error 429: ${'q'.repeat(400)} quota exceeded`;
    expect(recordedError(long)).toBe(long);
    expect(cannotAttemptReason({ stoppedBy: 'token cap (200,000 tokens)' })).toBeNull();   // no recorded call count: not inferred
    expect(quotaViolationsText({ error: { details: [] } })).toBe('');
  });
});

describe('the key tier, only as the record proves it', () => {
  test('a recorded free-tier quota proves free tier; an operator label is shown as a label; otherwise nothing is claimed', () => {
    expect(keyTierText({ keyLabel: 'paid', agent: { retries: [{ error: 'model API error 429: … id=GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] } })).toBe('free-tier quota (named by a recorded 429)');
    expect(keyTierText({ keyLabel: 'paid', agent: { retries: [] } })).toBe('operator label "paid" (not evidence of the tier)');
    expect(keyTierText({ agent: { retries: [] } })).toBeNull();
    const html = renderHostedReceipt(capped({ keyLabel: undefined }), 'x');
    expect(html).not.toContain('<strong>Model key:</strong>');
    expect(html).not.toMatch(/paid-tier/);
  });
});
