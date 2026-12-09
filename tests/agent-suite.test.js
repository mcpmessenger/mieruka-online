// agent-suite-v1 (2026-12-08): A1 / A4 definitions, their verifiers, the operator-only intake path, the runner's
// routing, and the separate /agent-suite table built from receipts only.
import crypto from 'crypto';
import fs from 'fs';
import { freeEncoder } from '../harness/counter.js';
import { TASKS, A1_FIELDS, SUITE_STACKS, SUITE_CAPS, verifyA1, parseEcho, normalizeA4, verifyA4, referenceFromApi, verifySuiteTask, A4_REFERENCE_URL } from '../harness/hosted/agent-suite.js';
import { runTask } from '../harness/hosted/run-task.js';
import { createIntake } from '../infra/api/intake.mjs';
import { renderAgentSuite, renderHostedReceipt, failureSummary } from '../app/public/render-hosted.js';

afterAll(() => freeEncoder());
const KEY = 'AIza' + 'Q'.repeat(35);
const read = p => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const echoPage = form => ({ url: 'https://httpbin.org/post', text: `Pretty-print\n${JSON.stringify({ args: {}, data: '', form, headers: {}, url: 'https://httpbin.org/post' }, null, 2)}` });
const REF = 'In computing, plain text is a loose term for data (e.g. file contents) that represent only characters of readable material but not its graphical representation nor other objects (floating-point numbers, images, etc.).';

describe('definitions', () => {
  test('two tasks, six stacks, caps equal to the hosted task caps on the box', () => {
    expect(Object.keys(TASKS)).toEqual(['A1', 'A4']);
    expect(SUITE_STACKS).toEqual(['glazyr', 'playwright', 'axtree', 'cdp', 'browser-use', 'stagehand']);
    expect(SUITE_CAPS).toEqual({ tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 });
    expect(read('infra/box/supervisor.mjs')).toContain('task:    { wallClockMs: 10 * 60_000, tokens: 200_000, maxTurns: 40 }');
    for (const v of Object.values(A1_FIELDS)) expect(TASKS.A1.goal.toLowerCase()).toContain(v.toLowerCase());
    expect(TASKS.A1.url).toBe('https://httpbin.org/forms/post');
    expect(TASKS.A4.url).toBe('https://en.wikipedia.org/wiki/Plain_text');
  });
  test('the dated doc states the tasks, the match rules and the caps', () => {
    const doc = read('docs/agent-suite/2026-12-08-agent-suite-v1.md');
    expect(doc).toMatch(/\*\*Date:\*\* 2026-12-08/);
    expect(doc).toContain(TASKS.A1.goal);
    expect(doc).toContain(TASKS.A4.goal);
    for (const s of ['200,000', '10 minutes (600,000 ms)', '| Model calls | 40 |', 'httpbin-echo/v1', 'wiki-lead/v1', 'Cannot attempt — agent loops cannot be killed and resumed mid-flight']) expect(doc).toContain(s);
  });
});

describe('A1 verifier httpbin-echo/v1', () => {
  test('PASS only on the /post echo with every value exact', () => {
    const v = verifyA1(echoPage({ ...A1_FIELDS, custname: '  Ada Lovelace ' }));
    expect(v.verdict).toBe('PASS');
    expect(v.evidence.checks).toHaveLength(7);
    expect(v.evidence.checks.every(c => c.found)).toBe(true);
  });
  test('the form page itself is a miss, even though it names every value (no earlier-page text can pass)', () => {
    const v = verifyA1({ url: 'https://httpbin.org/forms/post', text: Object.values(A1_FIELDS).join(' ') });
    expect(v.verdict).toBe('FAIL');
    expect(v.reason).toBe('the final URL is https://httpbin.org/forms/post, expected https://httpbin.org/post (the form was not submitted)');
  });
  test('a wrong value, a missing field, or a second topping is a miss, with expected vs observed per field', () => {
    const v = verifyA1(echoPage({ ...A1_FIELDS, custtel: '555 0100', topping: ['mushroom', 'onion'], comments: undefined }));
    expect(v.verdict).toBe('FAIL');
    const by = Object.fromEntries(v.evidence.checks.filter(c => c.kind === 'field').map(c => [c.field, c]));
    expect(by.custtel).toMatchObject({ expected: '555-0100', observed: '555 0100', found: false });
    expect(by.topping).toMatchObject({ expected: 'mushroom', observed: ['mushroom', 'onion'], found: false });
    expect(by.comments).toMatchObject({ observed: null, found: false });
    expect(v.reason).toContain('custtel: expected "555-0100", observed "555 0100"');
  });
  test('the echo is read from the page text around Chromium\u2019s JSON viewer chrome', () => {
    expect(parseEcho('Pretty-print\n{"form": {"a": "b"}}')).toEqual({ form: { a: 'b' } });
    expect(parseEcho('no json here')).toBeNull();
  });
});

describe('A4 verifier wiki-lead/v1', () => {
  test('the normalisation is the one the doc states', () => {
    expect(normalizeA4('Plain text[1] is \u201cloose\u201d \u2014 e.g. DATA[citation needed].')).toBe('plain text is loose e g data');
  });
  test('PASS when the answer contains the paragraph (citations, quotes and spacing aside); FAIL for a paraphrase or a shortened paragraph', () => {
    const ref = { paragraph: REF, revision: 123 };
    expect(verifyA4({ answer: `The opening paragraph is: "${REF.replace('data', 'data[2]')}"`, reference: ref }).verdict).toBe('PASS');
    const short = verifyA4({ answer: REF.split(' ').slice(0, 15).join(' '), reference: ref });
    expect(short.verdict).toBe('FAIL');
    expect(short.reason).toBe('the answer does not contain the opening paragraph: 16 of 34 reference words matched in order, first difference at reference word 17 ("only")');   // "e.g." normalises to two words
    expect(verifyA4({ answer: 'Plain text means text without formatting.', reference: ref }).verdict).toBe('FAIL');
    expect(verifyA4({ answer: '', reference: ref }).reason).toBe('the agent gave no answer (its finish summary is empty)');
    expect(short.evidence).toMatchObject({ reference: REF, referenceRevision: 123, referenceSource: A4_REFERENCE_URL });
  });
  test('a reference too short to compare, or one that cannot be fetched, is a verifier error (it stops the suite)', async () => {
    expect(verifyA4({ answer: 'x', reference: { paragraph: 'too short' } })).toMatchObject({ verifierError: true });
    const v = await verifySuiteTask({ task: 'A4', answer: REF, fetchImpl: async () => ({ ok: false, status: 503 }) });
    expect(v).toMatchObject({ verdict: 'FAIL', verifierError: true, reason: 'verifier error: the reference could not be fetched: HTTP 503' });
  });
  test('the reference is the first paragraph of the API\u2019s intro extract, with its revision', async () => {
    const api = { query: { pages: [{ title: 'Plain text', lastrevid: 987, extract: `\n${REF}\n\nThe second paragraph.` }] } };
    expect(referenceFromApi(api)).toEqual({ paragraph: REF, title: 'Plain text', revision: 987 });
    const v = await verifySuiteTask({ task: 'A4', answer: REF, fetchImpl: async url => { expect(url).toBe(A4_REFERENCE_URL); return { ok: true, json: async () => api }; } });
    expect(v.verdict).toBe('PASS');
  });
});

describe('the operator-only intake path', () => {
  const intake = queue => createIntake({ env: { IP_SALT: 's', OPERATOR_TOKEN_SHA256: crypto.createHash('sha256').update('op').digest('hex') }, put: async () => {}, get: async () => null, list: async () => [], send: async b => { queue.push(JSON.parse(b)); }, encrypt: async () => 'E',
    bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
  const post = (h, body, headers = {}) => h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.30' } }, rawPath: '/jobs', headers, body: JSON.stringify(body) });
  const OP = { 'x-mieruka-operator': 'op' };
  test('a suite job takes its URL, goal and expected end state from the definition alone, with the key label', async () => {
    const q = [];
    const r = await post(intake(q), { suiteTask: 'A1', url: 'https://evil.test/', goal: 'something else', stacks: ['glazyr'], provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, keyLabel: 'paid' }, OP);
    expect(r.statusCode).toBe(202);
    expect(q[0]).toMatchObject({ stack: 'glazyr', url: TASKS.A1.url, goal: TASKS.A1.goal, expected: TASKS.A1.expected, suiteTask: 'A1', keyLabel: 'paid', model: 'gemini-3.5-flash' });
    expect(JSON.stringify(q[0])).not.toContain(KEY);
    const q4 = [];
    await post(intake(q4), { suiteTask: 'A4', stacks: ['stagehand'], provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, keyLabel: 'paid' }, OP);
    expect(q4[0]).toMatchObject({ stack: 'stagehand', url: TASKS.A4.url, goal: TASKS.A4.goal, suiteTask: 'A4' });
  });
  test('refused: a visitor suite job, a visitor key label, an unknown task or label, a stack outside the suite', async () => {
    const q = [];
    const h = intake(q);
    const base = { suiteTask: 'A1', stacks: ['glazyr'], provider: 'google', apiKey: KEY };
    expect((await post(h, base)).statusCode).toBe(403);
    expect((await post(h, { url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, stacks: ['glazyr'], provider: 'google', apiKey: KEY, keyLabel: 'paid' })).statusCode).toBe(403);
    expect(JSON.parse((await post(h, { ...base, suiteTask: 'A2' }, OP)).body).error).toBe('suiteTask must be one of A1, A4');
    expect((await post(h, { ...base, keyLabel: 'mine' }, OP)).statusCode).toBe(400);
    expect((await post(h, { ...base, stacks: ['no-such'] }, OP)).statusCode).toBe(400);
    expect(q).toHaveLength(0);
  });
});

describe('the runner verifies a suite job with its task verifier', () => {
  test('A1 on the /post echo: PASS by httpbin-echo/v1, the receipt names the suite and task', async () => {
    const job = { jobId: 'job-as-1', stack: 'cdp', suiteTask: 'A1', url: TASKS.A1.url, goal: TASKS.A1.goal, expected: TASKS.A1.expected, provider: 'google', model: 'gemini-3.5-flash', caps: SUITE_CAPS };
    const fin = { text: '', toolCalls: [{ id: 'f', name: 'finish', input: { summary: 'submitted' } }], usage: { input: 1, output: 1 }, stop: 'STOP', assistant: { role: 'assistant', raw: {} } };
    const s = { navigate: async () => 'p', read: async () => 'p', click: async () => 'ok', type: async () => 'ok', submit: async () => 'ok' };
    const out = await runTask(job, KEY, { runCdpSession: async ({ run }) => run(s, { page: { evaluate: async () => JSON.stringify(echoPage(A1_FIELDS)) } }), callModelImpl: async () => fin });
    expect(out.verifier).toMatchObject({ verdict: 'PASS', methodId: 'httpbin-echo/v1' });
    expect(out.suite).toEqual({ id: 'agent-suite-v1', defined: '2026-12-08', task: 'A1', name: 'Agent form submit', scenarioOf: 'S1', verifier: 'httpbin-echo/v1' });
    expect(out.result.success).toBe(true);
  });
  test('A4: the agent\u2019s finish summary is the answer compared with the fetched reference', async () => {
    const job = { jobId: 'job-as-4', stack: 'cdp', suiteTask: 'A4', url: TASKS.A4.url, goal: TASKS.A4.goal, expected: TASKS.A4.expected, provider: 'google', model: 'gemini-3.5-flash', caps: SUITE_CAPS };
    const fin = { text: '', toolCalls: [{ id: 'f', name: 'finish', input: { summary: REF } }], usage: { input: 1, output: 1 }, stop: 'STOP', assistant: { role: 'assistant', raw: {} } };
    const s = { navigate: async () => 'p', read: async () => 'p', click: async () => 'ok', type: async () => 'ok', submit: async () => 'ok' };
    const api = { query: { pages: [{ title: 'Plain text', lastrevid: 1, extract: REF }] } };
    const out = await runTask(job, KEY, { runCdpSession: async ({ run }) => run(s, { page: { evaluate: async () => JSON.stringify({ url: TASKS.A4.url, text: 'x' }) } }), callModelImpl: async () => fin, fetchImpl: async () => ({ ok: true, json: async () => api }) });
    expect(out.verifier).toMatchObject({ verdict: 'PASS', methodId: 'wiki-lead/v1' });
  });
});

describe('the /agent-suite table', () => {
  const rec = (over = {}) => ({ kind: 'task', status: 'done', stack: 'glazyr', keyLabel: 'paid', suite: { id: 'agent-suite-v1', task: 'A1' }, task: { url: 'u', goal: 'g', expected: {} },
    agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 3, modelUsage: { input: 10, output: 2 }, retries: [], retryPolicy: { classes: ['429', '503', 'timeout-no-response'] } },
    verifier: { verdict: 'PASS', reason: 'ok', methodId: 'httpbin-echo/v1', evidence: { finalUrl: 'https://httpbin.org/post', checks: [] } },
    results: [{ success: true, tokensTotal: 1234 }], receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 1234, latencyMs: 9, success: true }] }, ...over });
  test('built from receipts only: a task without any receipt has no column; S3 is "cannot attempt"; the note says it is a separate dataset', () => {
    const html = renderAgentSuite({ suite: 'agent-suite-v1', cells: [{ stack: 'glazyr', task: 'A1', receiptId: 'aaaaaaaa-1' }] }, { 'aaaaaaaa-1': rec() });
    expect(html).toContain('A1 \u2014 agent form submit (agent version of S1)');
    expect(html).not.toContain('A4 \u2014 agent extraction');
    expect(html).toContain('Cannot attempt \u2014 agent loops cannot be killed and resumed mid-flight');
    expect(html).toContain('<strong>A separate dataset.</strong>');
    expect(html).toContain('served 1,234 tokens; tokens per correct task 1,234');
    expect(html).toContain('href="/receipts/aaaaaaaa-1"');
    expect(html).not.toContain('Playwright MCP');   // no row without a receipt
  });
  test('tallies: PASS of scored runs; a provider-error run is shown, labelled, and not counted; an unreadable receipt leaves its cell out', () => {
    const pe = rec({ stack: 'playwright', status: 'failed', classification: 'no-verdict-provider-error', agent: { ...rec().agent, error: 'model API error 503: x' }, verifier: { verdict: 'FAIL', reason: 'r', evidence: { checks: [] } }, results: [{ success: false, tokensTotal: 50 }], receipt: { stacks: [{ stack: 'playwright', tokensTotal: 50, latencyMs: 1, success: false }] } });
    const fail = rec({ stack: 'axtree', verifier: { verdict: 'FAIL', reason: 'r', evidence: { checks: [] } }, results: [{ success: false, tokensTotal: 70 }], receipt: { stacks: [{ stack: 'axtree', tokensTotal: 70, latencyMs: 1, success: false }] } });
    const html = renderAgentSuite({ suite: 'agent-suite-v1', cells: [
      { stack: 'glazyr', task: 'A1', receiptId: 'g' }, { stack: 'playwright', task: 'A1', receiptId: 'p' }, { stack: 'axtree', task: 'A1', receiptId: 'x' }, { stack: 'cdp', task: 'A1', receiptId: 'gone' }] }, { g: rec(), p: pe, x: fail, gone: null });
    expect(html).toContain('<strong>1 of 2</strong> passed<span class="cell-sub">1 not scored (no verdict, or cannot attempt), not counted</span>');
    expect(html).toContain('No verdict \u2014 provider error');
    expect(html).toContain('tokens per correct task unset (no verdict)');
    expect(html).not.toContain('raw CDP');
  });
  test('a suite receipt names the suite, the task and the key label, and shows A1 fields as expected vs observed', () => {
    const v = verifyA1(echoPage({ ...A1_FIELDS, size: 'large' }));
    const r = rec({ verifier: { ...v, methodId: 'httpbin-echo/v1' }, results: [{ success: false, tokensTotal: 9, actions: [] }], suite: { id: 'agent-suite-v1', task: 'A1', name: 'Agent form submit', scenarioOf: 'S1', verifier: 'httpbin-echo/v1' } });
    const html = renderHostedReceipt(r, 'r1');
    expect(html).toContain('<strong>Suite:</strong> agent-suite-v1 task A1 (Agent form submit, agent version of S1; verifier <code>httpbin-echo/v1</code>)');
    expect(html).toContain('<strong>Model key:</strong> operator label &quot;paid&quot; (not evidence of the tier)');
    expect(html).toContain('field <code>size</code>: expected <code>&quot;medium&quot;</code>, observed <code>&quot;large&quot;</code>: <span class="fail">not found</span>');
    expect(failureSummary(r)).toContain('<td><strong>Field size</strong></td><td>expected <code>&quot;medium&quot;</code>, observed <code>&quot;large&quot;</code></td>');
  });
  test('the page has its own route and links from /hosted; the hosted function bundles the index', () => {
    const build = read('app/public/build.js');
    expect(build).toContain("{ src: '^/agent-suite$', dest: '/hosted?page=agent-suite' }");
    expect(build).toContain("'agent-suite-index.js'");
  });
});
