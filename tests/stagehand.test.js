// The Stagehand stack: snapshot as the page representation, act() model calls through the client-side hook (counted),
// the same verifier, the receipt naming the stack, its version and its installed-set checksum.
import crypto from 'crypto';
import fs from 'fs';
import { createCounter, freeEncoder } from '../harness/counter.js';
import { geminiRequest, stagehandResult, clientModel, createStagehandSession, runStagehandSession, ACT_NOTE, STACK_ID } from '../harness/hosted/stagehand.js';
import { runTask, TASK_STACKS } from '../harness/hosted/run-task.js';
import { createIntake, TASK_STACKS as INTAKE_STACKS, UNLISTED_STACKS as INTAKE_UNLISTED, unlistedProblem } from '../infra/api/intake.mjs';
import { renderRunPage, renderHostedReceipt, resultSummary, STAGEHAND_ACT_NOTE } from '../app/public/render-hosted.js';
import { stackLabel, UNLISTED_STACKS } from '../app/public/data.js';

afterAll(() => freeEncoder());
const KEY = 'AIza' + 'S'.repeat(35);
const CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };
const gemini = (text, usage = { promptTokenCount: 1200, candidatesTokenCount: 40, thoughtsTokenCount: 10 }) => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: usage });

describe('the client-side model hook (act() model calls)', () => {
  test('a JSON-schema request becomes a Gemini request with the schema, system prompt and thinking level; the answer comes back as structured content', () => {
    const params = { systemPrompt: 'sys', messages: [{ role: 'user', content: { type: 'text', text: 'tree: [0-5] link: Next' } }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }],
      responseFormat: { type: 'json_schema', name: 'act', schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { elementId: { type: 'string' } } } } };
    const body = geminiRequest(params, { maxTokens: 8192, thinking: 'low' });
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
    expect(body.contents.map(c => c.role)).toEqual(['user', 'model']);
    expect(body.generationConfig).toMatchObject({ maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'low' }, responseMimeType: 'application/json', responseJsonSchema: { type: 'object', properties: { elementId: { type: 'string' } } } });
    const out = stagehandResult(gemini('{"elementId":"0-5"}'), params);
    expect(out).toMatchObject({ role: 'assistant', outputFormat: 'json_schema', structuredContent: { elementId: '0-5' }, usage: { inputTokens: 1200, outputTokens: 50, totalTokens: 1250 } });
    expect(() => stagehandResult(gemini('not json'), params)).toThrow(/not the JSON its schema asked for/);
  });

  test('tools become function declarations; a function call comes back as tool_use', () => {
    const params = { messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], tools: [{ name: 'click', description: 'd', inputSchema: { type: 'object', properties: {} } }] };
    expect(geminiRequest(params, null).tools).toEqual([{ functionDeclarations: [{ name: 'click', description: 'd', parametersJsonSchema: { type: 'object', properties: {} } }] }]);
    const out = stagehandResult({ candidates: [{ content: { parts: [{ functionCall: { name: 'click', args: { id: '1' } } }] } }], usageMetadata: {} }, params);
    expect(out.content).toEqual([{ type: 'tool_use', id: 'click#0', name: 'click', input: { id: '1' } }]);
    expect(out.outputFormat).toBe('text');
  });

  test('every call is recorded as served tokens (the prompt) and summed as model tokens; the key goes only in the request header', async () => {
    const counter = createCounter({ cap: null });
    const usage = { input: 0, output: 0, calls: 0, images: 0, imageBytes: 0 };
    const sent = [];
    const fetchImpl = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200, text: async () => JSON.stringify(gemini('{"a":1}')) }; };
    const m = clientModel({ provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, counter, usage, caps: CAPS, fetchImpl });
    await m.generate({ systemPrompt: 'pick the element', messages: [{ role: 'user', content: [{ type: 'text', text: 'snapshot '.repeat(200) }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }], responseFormat: { type: 'json_schema', name: 'x', schema: {} } });
    expect(sent[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
    expect(sent[0].init.headers['x-goog-api-key']).toBe(KEY);
    expect(sent[0].init.body).not.toContain(KEY);
    expect(usage).toMatchObject({ input: 1200, output: 50, calls: 1, images: 1, imageBytes: 3 });
    const [a] = counter.getActions();
    expect(a.tool).toBe('stagehand act: model call');
    expect(a.tokensOut).toBeGreaterThan(200);
  });

  test('a model call past the token cap is refused with a cap error the agent loop records as a cap stop', async () => {
    const usage = { input: 150_000, output: 0, calls: 3, images: 0, imageBytes: 0 };
    const m = clientModel({ provider: 'google', model: 'gemini-3.5-flash', apiKey: KEY, counter: createCounter({ cap: null }), usage, caps: CAPS,
      agentUsage: () => ({ input: 60_000, output: 0 }), fetchImpl: async () => { throw new Error('must not be called'); } });
    await expect(m.generate({ messages: [] })).rejects.toMatchObject({ name: 'TokenCapError', message: expect.stringMatching(/^token cap \(200,000 tokens\) reached: 210000 model tokens/) });
  });

  test('providers other than Google are refused (the hook is implemented for Gemini)', () => {
    expect(() => clientModel({ provider: 'anthropic', model: 'm', apiKey: 'k', counter: null, usage: {}, caps: CAPS })).toThrow(/runs on google models in this build/);
  });
});

describe('the verb session', () => {
  const fakes = (actImpl) => {
    let url = 'about:blank';
    const page = { goto: async u => { url = u; }, url: async () => url, snapshot: async () => ({ formattedTree: `[0-2] RootWebArea: ${url}\n  [0-9] link: A Light in the ...`, xpathMap: {}, urlMap: {} }) };
    const sh = { act: actImpl ?? (async (instruction) => { url = 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html'; return { data: { success: true, message: `did ${instruction}`, actionDescription: 'link', actions: [] } }; }) };
    return { page, sh };
  };

  test('navigate and read return Stagehand\u2019s snapshot (counted); click goes through act() and reports where the page is', async () => {
    const counter = createCounter({ cap: null });
    const { page, sh } = fakes();
    const s = createStagehandSession({ sh, page, counter });
    expect(await s.navigate('https://books.toscrape.com/')).toContain('[0-9] link: A Light in the ...');
    expect(await s.read()).toContain('RootWebArea');
    expect(await s.click('A Light in the ...')).toMatch(/^did click "A Light in the \.\.\." \(link\); now at https:\/\/books\.toscrape\.com\/catalogue\/a-light-in-the-attic_1000/);
    expect(counter.getActions().map(a => a.tool)).toEqual(['page.goto+page.snapshot', 'page.snapshot', 'stagehand.act']);
  });

  test('type passes the text as an act() variable, not in the instruction', async () => {
    const calls = [];
    const { page, sh } = fakes(async (instruction, options) => { calls.push({ instruction, options }); return { data: { success: true, message: 'typed', actionDescription: '', actions: [] } }; });
    const s = createStagehandSession({ sh, page, counter: createCounter({ cap: null }) });
    await s.type('Email', 'ada@example.com');
    expect(calls[0]).toEqual({ instruction: 'type %text% into the "Email" field', options: { variables: { text: 'ada@example.com' } } });
  });

  test('a failed act() is a recorded tool error; a cap inside act() is rethrown as a cap', async () => {
    const counter = createCounter({ cap: null });
    const fail = createStagehandSession({ ...fakes(async () => ({ data: { success: false, message: 'no such element', actionDescription: '', actions: [] } })), counter });
    await expect(fail.click('Nope')).rejects.toThrow(/click: no such element/);
    expect(fail.lastResponse).toBe('Error: no such element');
    const cap = createStagehandSession({ ...fakes(async () => { throw new Error('act failed: token cap (200,000 tokens) reached: 1 model tokens'); }), counter });
    await expect(cap.click('x')).rejects.toMatchObject({ name: 'TokenCapError' });
  });

  test('runStagehandSession launches the local browser with the given Chromium, no sandbox flag in Chromium itself, the model hook, and closes everything', async () => {
    const log = [];
    const page = { goto: async () => {}, url: async () => 'u', snapshot: async () => ({ formattedTree: 't' }), evaluate: async () => JSON.stringify({ url: 'https://x/', text: 'T' }) };
    const browser = { context: { pages: async () => [page] }, close: async () => log.push('browser.close') };
    const sdk = {
      localBrowser: { launch: async o => { log.push(['launch', o]); return browser; } },
      Stagehand: { create: async o => { log.push(['create', typeof o.model.generate, o.browser === browser, o.apiKey, o.telemetry]); return { act: async () => ({ data: { success: true } }), close: async () => log.push('sh.close') }; } },
    };
    const job = { provider: 'google', model: 'gemini-3.5-flash', caps: CAPS };
    let state;
    const facts = await runStagehandSession({ job, apiKey: KEY, counter: createCounter({ cap: null }), sdk, chromiumPath: '/opt/chromium/chrome', version: '4.5.0',
      run: async (session, { readPageState }) => { await session.read(); state = await readPageState(); } });
    expect(log[0]).toEqual(['launch', { executablePath: '/opt/chromium/chrome', headless: true, chromiumSandbox: false, viewport: { width: 1280, height: 900 } }]);
    expect(log[1]).toEqual(['create', 'function', true, undefined, undefined]);   // no Browserbase key, no telemetry endpoint
    expect(log.slice(2)).toEqual(['sh.close', 'browser.close']);
    expect(state).toEqual({ url: 'https://x/', text: 'T' });
    expect(facts).toMatchObject({ package: '@browserbasehq/stagehand', version: '4.5.0', actModelUsage: { input: 0, output: 0 }, actModelCalls: 0, actNote: ACT_NOTE });
  });
});

describe('listing, intake and the receipt', () => {
  test('Stagehand is a task stack labelled "Stagehand"; while unlisted, /run has no checkbox and the page and intake agree', () => {
    expect(STACK_ID).toBe('stagehand');
    expect(TASK_STACKS).toContain('stagehand');
    expect(INTAKE_STACKS).toContain('stagehand');
    expect(stackLabel('stagehand')).toBe('Stagehand');
    expect(UNLISTED_STACKS).toEqual(INTAKE_UNLISTED);
    if (UNLISTED_STACKS.includes('stagehand')) expect(renderRunPage()).not.toContain('value="stagehand"');
    else expect(renderRunPage()).toContain('<label><input type="checkbox" name="stack" value="stagehand"> Stagehand</label>');
    expect(STAGEHAND_ACT_NOTE).toBe(ACT_NOTE);
  });

  const intake = (queue) => createIntake({ env: { IP_SALT: 's', OPERATOR_TOKEN_SHA256: crypto.createHash('sha256').update('op').digest('hex') }, put: async () => {}, get: async () => null, list: async () => [], send: async b => { queue.push(JSON.parse(b)); }, encrypt: async () => 'E',
    bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
  const post = (h, body, headers = {}) => h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.22' } }, rawPath: '/jobs', headers, body: JSON.stringify(body) });
  const body = over => ({ url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, stacks: ['stagehand'], provider: 'google', apiKey: KEY, model: 'gemini-3.5-flash', ...over });

  test('while unlisted, a visitor request is refused and an operator launch is queued; a non-Gemini provider is refused for it', async () => {
    const queue = [];
    const h = intake(queue);
    if (INTAKE_UNLISTED.includes('stagehand')) {
      const r = await post(h, body());
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).error).toBe('stagehand is not available yet (its runner image has not passed acceptance)');
      expect(unlistedProblem('stagehand')).toBe(JSON.parse(r.body).error);
      expect(queue).toHaveLength(0);
    }
    expect((await post(h, body(), { 'x-mieruka-operator': 'op' })).statusCode).toBe(202);
    expect(queue[0]).toMatchObject({ kind: 'task', stack: 'stagehand', provider: 'google', model: 'gemini-3.5-flash' });
    const r = await post(h, body({ provider: 'anthropic', apiKey: 'sk-ant-' + 'a'.repeat(40), model: undefined }), { 'x-mieruka-operator': 'op' });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toBe('the stagehand stack runs on google models only in this build');
  });

  test('the runner routes a stagehand job to the session; model tokens include act() calls; the receipt carries the facts, version, checksum and note', async () => {
    const job = { jobId: 'job-sh-1', stack: 'stagehand', url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 'Slow States of Collapse' }, provider: 'google', model: 'gemini-3.5-flash', caps: CAPS };
    const facts = { adapter: 'harness/hosted/stagehand.js', package: '@browserbasehq/stagehand', version: '4.5.0', actModelUsage: { input: 3000, output: 120 }, actModelCalls: 2, images: { count: 0, bytes: 0 }, actNote: ACT_NOTE };
    const out = await runTask(job, KEY, { runStagehandSession: async () => facts });
    expect(out.stagehand).toEqual(facts);
    expect(out.result).toMatchObject({ stack: 'stagehand', model: 'gemini-3.5-flash' });
    expect(out.verifier.methodId).toBe('page-state/v2');
    const rec = { kind: 'task', status: 'done', stack: 'stagehand', task: out.task, agent: { ...out.agent, modelUsage: { input: 9000, output: 400 } }, verifier: { ...out.verifier, verdict: 'PASS' }, stagehand: facts, results: [{ ...out.result, success: true }],
      versions: { stagehand: { package: '@browserbasehq/stagehand', version: '4.5.0', lockSha256: 'ab12cd34ef56' + '0'.repeat(52), browser: 'chromium-1255' } },
      receipt: { stacks: [{ stack: 'stagehand', tokensTotal: 100, latencyMs: 1, success: true }] } };
    const html = renderHostedReceipt(rec);
    expect(html).toContain('Stagehand');
    expect(html).toContain('@browserbasehq/stagehand@4.5.0');
    expect(html).toContain('installed set (package-lock.json) sha256 ab12cd34ef56');
    expect(html).toContain('stagehand-note');
    expect(html).toContain('act() model calls: 2 (3,000 in / 120 out, included in the model tokens).');
    expect(resultSummary(rec).servedNote).toBe(STAGEHAND_ACT_NOTE);
  });

  test('the image pins the whole Stagehand install: an exact version and a lock file with an integrity hash for every package', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../infra/box/stagehand/package.json', import.meta.url), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(new URL('../infra/box/stagehand/package-lock.json', import.meta.url), 'utf8'));
    expect(pkg.dependencies).toEqual({ '@browserbasehq/stagehand': '4.5.0' });
    const pk = Object.entries(lock.packages).filter(([k]) => k);
    expect(pk.length).toBeGreaterThan(0);
    expect(pk.filter(([, v]) => !v.integrity)).toEqual([]);
    const build = fs.readFileSync(new URL('../infra/box/build.sh', import.meta.url), 'utf8');
    expect(build).toMatch(/cd \/opt\/mieruka\/stagehand && timeout 900 npm ci --omit=dev --ignore-scripts/);
    expect(build).toMatch(/stagehand:\{ package:"@browserbasehq\/stagehand", version:\$sh, lockSha256:\$shlock/);
  });
});
