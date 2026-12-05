/**
 * agent-loop.test.js — the hosted task agent with a fake model and a fake stack session: caps stop a
 * runaway run with the cap named; the verdict comes from the verifier, not the agent; and the key is
 * never part of what the task runner or the supervisor writes.
 */
import fs from 'fs';
import { runTaskAgent } from '../harness/hosted/agent.js';
import { verifyEndState, urlFromRead } from '../harness/hosted/verify-task.js';
import { redact } from '../harness/hosted/providers.js';
import { switchableCounter } from '../harness/hosted/run-task.js';
import { createCounter, freeEncoder } from '../harness/counter.js';

afterAll(() => freeEncoder());
const KEY = 'sk-ant-api03-' + 'Z'.repeat(70);

function fakeSession(counter, pageText = '# url: https://example.test/\n1. RootWebArea "Example"') {
  const rec = (tool, text) => { counter.recordCdp('{}', text, tool, Date.now()); return text; };
  return { navigate: u => rec('navigate', pageText.replace('https://example.test/', u)), read: () => rec('read', pageText), click: t => rec('click', `clicked ${t}`), type: () => rec('type', 'typed'), submit: () => rec('submit', 'submitted') };
}
/** a model that never finishes: reads the page forever */
const loopingModel = ({ inputPerCall = 100 } = {}) => async () => ({ text: '', toolCalls: [{ id: String(Math.random()), name: 'read', input: {} }], usage: { input: inputPerCall, output: 10 }, stop: 'tool_use', assistant: { role: 'assistant', raw: {} } });

describe('caps stop a runaway task', () => {
  test('a goal that loops is stopped by the token cap, named', async () => {
    const counter = createCounter();
    const big = '# url: https://example.test/\n' + 'word '.repeat(4000);     // ~4k served tokens per read
    const r = await runTaskAgent({ session: fakeSession(counter, big), counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'loop', startUrl: 'https://example.test/', caps: { tokens: 50_000, wallClockMs: 600_000, maxTurns: 1000 }, callModelImpl: loopingModel() });
    expect(r.stoppedBy).toBe('token cap (50,000 tokens)');
    expect(counter.getTotals().tokensTotal).toBeGreaterThan(50_000);
    expect(counter.getTotals().tokensTotal).toBeLessThan(50_000 + 5_000);   // stops within one read of the cap
    expect(r.error).toBeNull();
  });
  test('model tokens count against the cap too', async () => {
    const counter = createCounter();
    const r = await runTaskAgent({ session: fakeSession(counter), counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'loop', startUrl: 'https://example.test/', caps: { tokens: 10_000, wallClockMs: 600_000, maxTurns: 1000 }, callModelImpl: loopingModel({ inputPerCall: 3000 }) });
    expect(r.stoppedBy).toBe('token cap (10,000 tokens)');
    expect(r.modelUsage.input + r.modelUsage.output).toBeGreaterThan(10_000);
  });
  test('the wall-clock cap stops it, named', async () => {
    let t = 0;
    const counter = createCounter();
    const r = await runTaskAgent({ session: fakeSession(counter), counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'loop', startUrl: 'https://example.test/', caps: { tokens: 1e9, wallClockMs: 600_000, maxTurns: 1000 }, callModelImpl: loopingModel(), now: () => (t += 60_000) });
    expect(r.stoppedBy).toBe('wall-clock cap (10 min)');
  });
  test('the turn cap stops it, named', async () => {
    const counter = createCounter();
    const r = await runTaskAgent({ session: fakeSession(counter), counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'loop', startUrl: 'https://example.test/', caps: { tokens: 1e9, wallClockMs: 1e9, maxTurns: 5 }, callModelImpl: loopingModel() });
    expect(r.stoppedBy).toBe('turn cap (5 model calls)');
    expect(r.turns).toBe(5);
  });
  test('a finish call ends the run with the agent\'s claim recorded, not judged', async () => {
    const counter = createCounter();
    const model = async () => ({ text: '', toolCalls: [{ id: '1', name: 'finish', input: { summary: 'Done, the order went through.' } }], usage: { input: 10, output: 5 }, stop: 'tool_use', assistant: { role: 'assistant', raw: {} } });
    const r = await runTaskAgent({ session: fakeSession(counter), counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://example.test/', caps: { tokens: 1e6, wallClockMs: 1e6, maxTurns: 10 }, callModelImpl: model });
    expect(r).toMatchObject({ stoppedBy: null, agentClaim: 'Done, the order went through.', turns: 1 });
  });
});

describe('independent verifier', () => {
  test('the agent claiming success does not make a PASS: only the final page does', () => {
    expect(verifyEndState({ finalRead: '# url: https://httpbin.org/forms/post\nform still empty', expected: { text: 'custname: Ada' } }).verdict).toBe('FAIL');
  });
  test('text and URL expectations, with evidence', () => {
    const v = verifyEndState({ finalRead: '- Page URL: https://shop.example/thanks?id=4\n- text: "Thank you for your order"', expected: { text: 'thank you for your ORDER', url: 'https://shop.example/thanks' } });
    expect(v.verdict).toBe('PASS');
    expect(v.evidence.finalUrl).toBe('https://shop.example/thanks?id=4');
    expect(v.evidence.checks.map(c => c.kind)).toEqual(['text', 'url']);
    expect(v.evidence.checks[0].excerpt).toMatch(/thank you for your order/);
  });
  test('a wrong final URL fails with the reason', () => {
    const v = verifyEndState({ finalRead: '# url: https://shop.example/cart', expected: { url: 'https://shop.example/thanks' } });
    expect(v).toMatchObject({ verdict: 'FAIL' });
    expect(v.reason).toMatch(/final URL is https:\/\/shop.example\/cart/);
  });
  test('URLs are read from each stack\'s header', () => {
    expect(urlFromRead('# url: https://a.test/x\n# title: "t"')).toBe('https://a.test/x');
    expect(urlFromRead('### Page\n- Page URL: https://b.test/y\n')).toBe('https://b.test/y');
  });
  test('the verification read is not the run\'s tokens', () => {
    const main = createCounter(), verification = createCounter();
    const sw = switchableCounter(main);
    sw.recordCdp('{}', 'run '.repeat(100), 'read', Date.now());
    sw.use(verification);
    sw.recordCdp('{}', 'verify '.repeat(100), 'read', Date.now());
    expect(main.getActions()).toHaveLength(1);
    expect(verification.getActions()).toHaveLength(1);
  });
});

describe('every stack starts the same way (navigate, then read)', () => {
  test('the harness navigates and reads; the model is given the read, and both are counted', async () => {
    const counter = createCounter();
    const calls = [];
    const s = fakeSession(counter, '# url: https://example.test/\nPAGE-READ');
    const session = { ...s, navigate: u => { calls.push('navigate'); s.navigate(u); return 'navigated (no page content)'; }, read: () => { calls.push('read'); return s.read(); } };
    let firstMessage;
    const model = async ({ messages }) => { firstMessage ??= messages[0].content; return { text: '', toolCalls: [{ id: '1', name: 'finish', input: { summary: 'x' } }], usage: { input: 1, output: 1 }, stop: 'tool_use', assistant: { role: 'assistant', raw: {} } }; };
    const r = await runTaskAgent({ session, counter, provider: 'anthropic', model: 'm', apiKey: KEY, goal: 'g', startUrl: 'https://example.test/', caps: { tokens: 1e6, wallClockMs: 1e6, maxTurns: 10 }, callModelImpl: model });
    expect(calls).toEqual(['navigate', 'read']);
    expect(r.steps.slice(0, 2)).toEqual([{ tool: 'navigate', by: 'harness', args: { url: 'https://example.test/' } }, { tool: 'read', by: 'harness', args: {} }]);
    expect(firstMessage).toMatch(/PAGE-READ/);
    expect(counter.getActions().map(a => a.tool)).toEqual(['navigate', 'read']);
  });
});

describe('verification method page-state/v2 (the final page read from the browser itself)', () => {
  test('the verdict uses the browser\'s URL and full text, not a stack\'s truncated rendering', () => {
    const truncatedStackRead = '# url: https://httpbin.org/post\n{ "form": { "comments": "", [truncated]';
    const pageState = { url: 'https://httpbin.org/post', text: '{\n  "args": {},\n  "form": {\n    "comments": "",\n    "custname": "Ada",\n    "custtel": ""\n  }\n}' };
    expect(verifyEndState({ finalRead: truncatedStackRead, expected: { text: '"custname": "Ada"' } }).verdict).toBe('FAIL');
    const v = verifyEndState({ pageState, expected: { text: '"custname": "Ada"', url: 'https://httpbin.org/post' } });
    expect(v.verdict).toBe('PASS');
    expect(v.evidence.finalUrl).toBe('https://httpbin.org/post');
    expect(v.evidence.pageExcerpt).toMatch(/"custname": "Ada"/);
    expect(v.evidence.pageTextChars).toBe(pageState.text.length);
    expect(v.evidence.checks[0].excerpt).toMatch(/"custname": "ada"/);
  });
  test('browser text is compared as is (no stack-quoting undone)', () => {
    expect(verifyEndState({ pageState: { url: 'https://a.test/', text: 'say \\"hi\\"' }, expected: { text: 'say "hi"' } }).verdict).toBe('FAIL');
  });
  test('Playwright browser_evaluate output is parsed (JSON string, possibly encoded twice)', async () => {
    const { parseEvaluateResult } = await import('../harness/hosted/page-state.js');
    const state = { url: 'https://httpbin.org/post', text: 'line 1\n"custname": "Ada"' };
    const once = JSON.stringify(JSON.stringify(state));
    expect(parseEvaluateResult(`### Result\n${once}\n\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate()\n\`\`\``)).toEqual(state);
    expect(parseEvaluateResult(`### Result\n${JSON.stringify(state)}\n`)).toEqual(state);
    expect(() => parseEvaluateResult('### Page\n- Page URL: x')).toThrow(/no result/);
  });
  test('the Playwright read goes on the verification counter, never the run\'s', async () => {
    const { readPlaywrightPageState } = await import('../harness/hosted/page-state.js');
    const main = createCounter(), verification = createCounter();
    let called;
    const client = { callTool: async (name, args) => { called = { name, args }; return { content: [{ type: 'text', text: `### Result\n${JSON.stringify(JSON.stringify({ url: 'https://a.test/', text: 'ok' }))}` }] }; } };
    expect(await readPlaywrightPageState(client, verification)).toEqual({ url: 'https://a.test/', text: 'ok' });
    expect(called.name).toBe('browser_evaluate');
    expect(called.args.function).toMatch(/location\.href/);
    expect(called.args.function).toMatch(/document\.body\.innerText/);
    expect(verification.getActions()).toHaveLength(1);
    expect(main.getActions()).toHaveLength(0);
  });
  test('the Glazyr read picks a real page target, never about:blank or devtools', async () => {
    const { pickPageTarget } = await import('../harness/hosted/page-state.js');
    const t = pickPageTarget([
      { type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://x/1' },
      { type: 'other', url: 'https://httpbin.org/post', webSocketDebuggerUrl: 'ws://x/2' },
      { type: 'page', url: 'devtools://devtools/x', webSocketDebuggerUrl: 'ws://x/3' },
      { type: 'page', url: 'https://httpbin.org/post', webSocketDebuggerUrl: 'ws://x/4' },
    ]);
    expect(t.webSocketDebuggerUrl).toBe('ws://x/4');
    expect(pickPageTarget([{ type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://x/1' }])).toBeNull();
  });
  test('the receipt\'s method field names page-state/v2, for every stack', () => {
    const src = fs.readFileSync(new URL('../harness/hosted/run-task.js', import.meta.url), 'utf8');
    expect(src).toMatch(/methodId: VERIFY_METHOD_ID, method: VERIFY_METHOD/);
    expect(src).toMatch(/readPuppeteerPageState\(page\)/);
    expect(src).toMatch(/readPlaywrightPageState\(client, verification\)/);
    expect(src).toMatch(/readGlazyrPageState\(\)/);
    expect(src).not.toMatch(/session\.read\(\)/);                     // the verdict never comes from the stack's read
  });
  test('the method constants', async () => {
    const m = await import('../harness/hosted/page-state.js');
    expect(m.VERIFY_METHOD_ID).toBe('page-state/v2');
    expect(m.VERIFY_METHOD.startsWith('page-state/v2: ')).toBe(true);
  });
  test('hosted receipts label the method; old receipts read as v1 and not comparable', async () => {
    const { verifierMethod } = await import('../app/public/render-hosted.js');
    expect(verifierMethod({ methodId: 'page-state/v2', method: 'page-state/v2: ...' })).toMatch(/<code>page-state\/v2<\/code>/);
    const old = verifierMethod({ method: 'deterministic comparison of a fresh read of the final page (taken by the harness, not the agent) with the expected end-state' });
    expect(old).toMatch(/v1: the stack's own read/);
    expect(old).toMatch(/not comparable with verdicts by method page-state\/v2/);
  });
});

describe('start-up fixes from acceptance run 2', () => {
  test('the MCP initialize request gets the connect timeout (not the SDK\'s 60 s default); tasks allow 180 s', () => {
    const connect = fs.readFileSync(new URL('../harness/registry/connect.js', import.meta.url), 'utf8');
    expect(connect).toMatch(/client\.connect\(transport, \{ timeout: connectTimeoutMs \}\)/);
    const run = fs.readFileSync(new URL('../harness/hosted/run-task.js', import.meta.url), 'utf8');
    expect(run).toMatch(/CONNECT_TIMEOUT_MS = 180_000/);
    expect(run).toMatch(/connectTimeoutMs: CONNECT_TIMEOUT_MS/);
  });
  test('runner boxes use unlimited CPU credits', () => {
    expect(fs.readFileSync(new URL('../infra/compute.yaml', import.meta.url), 'utf8')).toMatch(/CpuCredits: unlimited/);
  });
  test('the supervisor pre-reads the stacks\' files before it takes a job, bounded', () => {
    const src = fs.readFileSync(new URL('../infra/box/supervisor.mjs', import.meta.url), 'utf8');
    const main = src.slice(src.indexOf('async function main'));
    expect(main.indexOf('prewarm();')).toBeGreaterThan(0);
    expect(main.indexOf('prewarm();')).toBeLessThan(main.indexOf('ReceiveMessageCommand'));
    // every stack's start-up files first, the Python stack last; one overall budget, enforced on the whole reader group
    expect(src).toMatch(/PREWARM_DIRS = \['\/opt\/mieruka\/ms-playwright', '\/var\/lib\/mieruka\/glazyr-home', '\/home\/runner\/\.npm\/_npx', '\/opt\/mieruka\/glazyr', '\/opt\/mieruka\/app', '\/opt\/mieruka\/box', '\/opt\/mieruka\/stagehand', '\/opt\/mieruka\/bu'\]/);
    expect(src).toMatch(/PREWARM_TIMEOUT_MS = 600_000/);
    expect(src).toMatch(/execFileSync\('timeout', \['-k', '5', `\$\{Math\.ceil\(left \/ 1000\)\}s`, 'sh'/);
    // the hard stop still covers the longest job: the read budget + the edition cap + 3 minutes for boot and the queue wait
    const hardStopMin = Number(fs.readFileSync(new URL('../infra/box/mieruka-hardstop.timer', import.meta.url), 'utf8').match(/OnBootSec=(\d+)min/)[1]);
    const editionMin = Number(src.match(/edition: \{ wallClockMs: (\d+) \* 60_000/)[1]);
    expect(600_000 / 60_000 + editionMin + 3).toBeLessThanOrEqual(hardStopMin);
  });
});

describe('key non-persistence on the box', () => {
  test('redact removes the key and any 12-character slice of it', () => {
    const s = `error: invalid x-api-key ${KEY} (prefix ${KEY.slice(6, 30)})`;
    const r = redact(s, KEY);
    expect(r).not.toContain(KEY);
    for (let i = 0; i + 12 <= KEY.length; i += 6) expect(r).not.toContain(KEY.slice(i, i + 12));
  });
  test('the supervisor pipes the key on stdin, zeroes it, and never puts it or its ciphertext in a record', () => {
    const src = fs.readFileSync(new URL('../infra/box/supervisor.mjs', import.meta.url), 'utf8');
    const task = src.slice(src.indexOf('async function jobTask'), src.indexOf('// ── main'));
    expect(task).toMatch(/input: keyBuf/);
    expect(task).toMatch(/keyBuf\.fill\(0\)/);
    expect(task).toMatch(/EncryptionContext: \{ purpose: 'mieruka-visitor-key', jobId: job\.jobId \}/);
    expect(task).not.toMatch(/log\([^)]*key/i);
    const spec = task.slice(task.indexOf('const spec ='), task.indexOf('\n', task.indexOf('const spec =')));
    expect(spec).not.toMatch(/key/i);                                  // the job file the runner reads has no key
    const main = src.slice(src.indexOf('async function main'));
    expect(main).not.toMatch(/keyCiphertext/);                         // the record is built field by field, never from the message
    expect(main).not.toMatch(/\.\.\.job\b/);
  });
  test('the task runner reads the key from stdin only', () => {
    const src = fs.readFileSync(new URL('../harness/hosted/run-task.js', import.meta.url), 'utf8');
    expect(src).toMatch(/const key = await readStdin\(\)/);
    expect(src).not.toMatch(/process\.env\.[A-Z_]*KEY/);
    expect(src).toMatch(/redact\(JSON\.stringify\(out\), apiKey\)/);
  });
});

describe('model request bodies', () => {
  test('no sampling parameters are sent (current models reject temperature)', async () => {
    const { callModel } = await import('../harness/hosted/providers.js');
    for (const provider of ['anthropic', 'openai']) {
      let sent;
      const fetchImpl = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, text: async () => JSON.stringify(provider === 'anthropic' ? { content: [], usage: {} } : { choices: [{ message: {} }], usage: {} }) }; };
      await callModel({ provider, model: 'm', apiKey: 'sk-ant-' + 'x'.repeat(30), system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], fetchImpl });
      expect(sent).not.toHaveProperty('temperature');
      expect(sent).not.toHaveProperty('top_p');
    }
  });
});