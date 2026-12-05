// Raw CDP as a hosted task stack: the full DOM per read (harness/adapters/cdp.js's representation), listed on /run and at intake.
import { createCounter, freeEncoder } from '../harness/counter.js';
import { createCdpSession, clickXPath, fieldXPath, xpathLiteral, DOM_REQUEST, STACK_ID } from '../harness/hosted/cdp-session.js';
import { runTask, TASK_STACKS } from '../harness/hosted/run-task.js';
import { createIntake, TASK_STACKS as INTAKE_STACKS } from '../infra/api/intake.mjs';
import { renderRunPage } from '../app/public/render-hosted.js';
import { stackLabel } from '../app/public/data.js';

afterAll(() => freeEncoder());
const KEY = 'AIza' + 'C'.repeat(35);
const CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };

// a big DOM, so a cut anywhere would show
const BIG_DOM = { root: { nodeId: 1, nodeName: '#document', children: Array.from({ length: 3000 }, (_, i) => ({ nodeId: i + 2, nodeName: 'A', attributes: ['href', `/catalogue/book-${i}/index.html`] })) } };

function fakes({ hits = {} } = {}) {
  const calls = [];
  let url = 'about:blank';
  const cdp = {
    async send(method, params) {
      calls.push([method, params]);
      if (method === 'DOM.getDocument') return BIG_DOM;
      if (method === 'DOM.performSearch') { const n = Object.keys(hits).find(k => params.query.includes(k)); return { searchId: 's', resultCount: n ? 1 : 0, _n: n }; }
      if (method === 'DOM.getSearchResults') return { nodeIds: [7] };
      if (method === 'DOM.getBoxModel') return { model: { width: 10, height: 10, border: [0, 0, 10, 0, 10, 10, 0, 10] } };
      return {};
    },
  };
  const page = { async goto(u) { url = u; }, url: () => url, waitForNavigation: () => new Promise(() => {}) };
  return { cdp, page, calls };
}

describe('raw CDP hosted session', () => {
  test('navigate and read return the full DOM.getDocument (depth -1, pierce) unshortened, counted as served tokens', async () => {
    const counter = createCounter({ cap: null });
    const { cdp, page, calls } = fakes();
    const s = createCdpSession({ page, cdp, counter });
    const nav = await s.navigate('https://books.toscrape.com/');
    expect(nav).toBe(JSON.stringify(BIG_DOM));
    expect(nav.length).toBeGreaterThan(100_000);
    const read = await s.read();
    expect(read).toBe(JSON.stringify(BIG_DOM));
    expect(calls.filter(c => c[0] === 'DOM.getDocument')).toEqual([['DOM.getDocument', { depth: -1, pierce: true }], ['DOM.getDocument', { depth: -1, pierce: true }]]);
    const acts = counter.getActions();
    expect(acts.map(a => a.tool)).toEqual(['Page.navigate+DOM.getDocument', 'DOM.getDocument']);
    expect(DOM_REQUEST).toEqual({ method: 'DOM.getDocument', params: { depth: -1 } });
    expect(counter.getTotals().tokensTotal).toBeGreaterThan(20_000);
  });

  test('click finds the element by visible text with a CDP search and clicks its box centre; a miss is a recorded error', async () => {
    const counter = createCounter({ cap: null });
    const { cdp, page, calls } = fakes({ hits: { 'a light in the attic': true } });
    const s = createCdpSession({ page, cdp, counter });
    await expect(s.click('A Light in the Attic')).resolves.toMatch(/^clicked "A Light in the Attic"/);
    expect(calls.filter(c => c[0] === 'Input.dispatchMouseEvent').map(c => [c[1].type, c[1].x, c[1].y])).toEqual([['mousePressed', 5, 5], ['mouseReleased', 5, 5]]);
    await expect(s.click('No such link')).rejects.toThrow(/no visible element matches "No such link"/);
    expect(s.lastResponse).toMatch(/^Error: /);
  });

  test('XPath building quotes any text safely', () => {
    expect(xpathLiteral("it's")).toBe(`"it's"`);
    expect(xpathLiteral(`a'b"c`)).toBe(`concat('a', "'", 'b"c')`);
    expect(clickXPath('  Next  Page ')).toContain(`='next page'`);
    expect(fieldXPath('Email')).toContain(`@placeholder='Email'`);
  });
});

describe('raw CDP is a listed task stack', () => {
  test('in the task runner and intake, labelled "raw CDP", with a checkbox on /run', () => {
    expect(STACK_ID).toBe('cdp');
    expect(TASK_STACKS).toContain('cdp');
    expect(INTAKE_STACKS).toContain('cdp');
    expect(stackLabel('cdp')).toBe('raw CDP');
    expect(renderRunPage()).toContain('<label><input type="checkbox" name="stack" value="cdp"> raw CDP</label>');
  });

  test('a visitor request for raw CDP is queued as one cdp job', async () => {
    const queue = [];
    const h = createIntake({ env: { IP_SALT: 's' }, put: async () => {}, get: async () => null, list: async () => [], send: async b => { queue.push(JSON.parse(b)); }, encrypt: async () => 'E',
      bumpQuota: async () => true, getQuota: async () => 0, dispatch: async () => {}, lookup: async () => [{ address: '93.184.215.14', family: 4 }], log: () => {} });
    const r = await h({ requestContext: { http: { method: 'POST', sourceIp: '198.51.100.21' } }, rawPath: '/jobs', headers: {},
      body: JSON.stringify({ url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, stacks: ['cdp'], provider: 'google', apiKey: KEY, model: 'gemini-3.5-flash' }) });
    expect(r.statusCode).toBe(202);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ kind: 'task', stack: 'cdp', model: 'gemini-3.5-flash' });
  });

  test('the runner routes a cdp job to the raw CDP session; the receipt names the stack and model', async () => {
    let used = false;
    const job = { jobId: 'job-cdp-1', stack: 'cdp', url: 'https://books.toscrape.com/', goal: 'g', expected: { text: 't' }, provider: 'google', model: 'gemini-3.5-flash', caps: CAPS };
    const out = await runTask(job, KEY, { runCdpSession: async () => { used = true; } });
    expect(used).toBe(true);
    expect(out.result).toMatchObject({ stack: 'cdp', model: 'gemini-3.5-flash', success: false });
    expect(out.verifier.verdict).toBe('FAIL');
    expect(out.verifier.reason).toMatch(/could not be read from the browser/);
  });
});
