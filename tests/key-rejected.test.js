// Ruling 2026-12-08: a run whose model key was rejected (Google's 400 "API key not valid", or 401/403) has no verdict:
// "No verdict — key rejected", derived from the recorded agent error; records are never rewritten; out of tallies.
import { renderHostedReceipt, resultSummary, runFailed, failureSummary, isKeyRejected, isProviderError, renderAgentSuite, KEY_REJECTED_LABEL } from '../app/public/render-hosted.js';

// the recorded shape of the eight 2026-12-09 suite receipts (e6f7991e … 639f56ea)
const rejected = (over = {}) => ({ kind: 'task', status: 'failed', stoppedBy: null, stack: 'glazyr', keyLabel: 'paid', suite: { id: 'agent-suite-v1', task: 'A1', name: 'Agent form submit', scenarioOf: 'S1', verifier: 'httpbin-echo/v1' },
  task: { url: 'https://httpbin.org/forms/post', goal: 'g', expected: { url: 'https://httpbin.org/post' } },
  agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 1, modelUsage: { input: 0, output: 0 }, error: 'model API error 400: API key not valid. Please pass a valid API key.', steps: [{ tool: 'navigate', by: 'harness' }, { tool: 'read', by: 'harness' }], retries: [], retryPolicy: { classes: ['429', '503', 'timeout-no-response'] } },
  verifier: { verdict: 'FAIL', reason: 'the final URL is https://httpbin.org/forms/post, expected https://httpbin.org/post (the form was not submitted)', methodId: 'httpbin-echo/v1', evidence: { finalUrl: 'https://httpbin.org/forms/post', checks: [] } },
  results: [{ stack: 'glazyr', success: false, tokensTotal: 457, actions: [] }], receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 457, latencyMs: 23633, success: false, tokensPerCorrectTask: null }] }, ...over });

describe('No verdict \u2014 key rejected', () => {
  test('Browser Use\u2019s own client reports a 429/5xx as Model*Error: status_code: N \u2014 a provider error, no verdict, not a FAIL', () => {
    const bu = rejected({ stack: 'browser-use', agent: { ...rejected().agent, error: "ModelRateLimitError: status_code: 429, model_name: gemini-3.5-flash, body: {'error': {'code': 429, 'message': 'You exceeded your current quota'}}" } });
    expect(isProviderError(bu)).toBe(true);
    expect(resultSummary(bu, 'b')).toMatchObject({ verdict: 'No verdict \u2014 provider error', providerError: true, failed: false });
    expect(isProviderError(rejected({ agent: { ...rejected().agent, error: 'ModelProviderError: status_code: 503, model_name: m' } }))).toBe(true);
    expect(isProviderError(rejected({ agent: { ...rejected().agent, error: 'ModelProviderError: status_code: 400, model_name: m' } }))).toBe(false);
  });
  test('the recorded 400 "API key not valid" (and 401/403) is a rejected key; other errors are not', () => {
    expect(isKeyRejected(rejected())).toBe(true);
    for (const e of ['model API error 401: unauthenticated', 'model API error 403: permission denied']) expect(isKeyRejected(rejected({ agent: { ...rejected().agent, error: e } }))).toBe(true);
    for (const e of ['model API error 400: bad request', 'model API error 503: high demand', 'the click failed', null]) expect(isKeyRejected(rejected({ agent: { ...rejected().agent, error: e } }))).toBe(false);
    expect(isProviderError(rejected())).toBe(false);
    expect(isKeyRejected(rejected({ stoppedBy: 'token cap (200,000 tokens)' }))).toBe(false);
  });
  test('the receipt page shows the label, not FAIL; the record is unchanged by rendering', () => {
    const rec = rejected();
    const before = JSON.stringify(rec);
    const html = renderHostedReceipt(rec, 'e6f7991e');
    expect(KEY_REJECTED_LABEL).toBe('No verdict \u2014 key rejected');
    expect(html).toContain('<strong>Verdict:</strong> <span class="muted">No verdict \u2014 key rejected</span>');
    expect(html).toContain('ended on a rejected model key (no verdict)');
    expect(html).toContain('Key rejected: model API error 400: API key not valid.');
    expect(html).not.toContain('Why this run failed');
    expect(html).not.toContain('<span class="fail">FAIL</span>');
    expect(runFailed(rec)).toBe(false);
    expect(failureSummary(rec)).toContain('The model API rejected the run\u2019s key before the agent could act');
    expect(JSON.stringify(rec)).toBe(before);
  });
  test('the /run result and the suite table count it as no verdict, never as a FAIL', () => {
    expect(resultSummary(rejected(), 'x')).toMatchObject({ verdict: 'No verdict \u2014 key rejected', keyRejected: true, providerError: false, noVerdict: true, failed: false, servedTokens: 457 });
    const html = renderAgentSuite({ suite: 'agent-suite-v1', cells: [{ stack: 'glazyr', task: 'A1', receiptId: 'k1' }] }, { k1: rejected() });
    expect(html).toContain('<strong>0 of 0</strong> passed<span class="cell-sub">1 with no verdict (provider error or key rejected), not counted</span>');
    expect(html).toContain('tokens per correct task unset (no verdict)');
  });
});
