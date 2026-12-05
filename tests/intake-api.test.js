/**
 * intake-api.test.js — the hosted job intake, against in-memory fakes of S3, SQS, KMS, DynamoDB and
 * the dispatcher: the job flow, the pre-launch egress refusals, and that the visitor's key is never
 * stored, logged, queued in plaintext or returned.
 */
import crypto from 'crypto';
import { createIntake, validateJobBody } from '../infra/api/intake.mjs';

const KEY = 'sk-ant-api03-' + 'K'.repeat(60) + '-TESTKEYTAIL';
const OPERATOR = 'operator-token-for-tests';
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

function harness({ lookup = async () => [{ address: '93.184.215.14', family: 4 }], quota = 5 } = {}) {
  const store = new Map(), queue = [], logs = [], encryptCalls = [], dispatches = [];
  const counts = new Map();
  let n = 0;
  const handler = createIntake({
    env: { DAILY_CAP: String(quota), IP_SALT: 'salt', OPERATOR_TOKEN_SHA256: sha256(OPERATOR), PROXY_SECRET_SHA256: sha256('proxy-secret') },
    put: async (k, b) => { store.set(k, b); },
    get: async k => store.get(k) ?? null,
    list: async () => [...store.keys()].filter(k => k.startsWith('receipts/')).map(k => ({ id: k.slice(9, -5) })),
    send: async body => { queue.push(body); },
    encrypt: async (plain, ctx) => { encryptCalls.push(ctx); return Buffer.from(`ENC(${ctx.jobId})`).toString('base64'); },
    bumpQuota: async (pk, k, max) => { const c = counts.get(pk) ?? 0; if (c + k > max) return false; counts.set(pk, c + k); return true; },
    dispatch: async () => { dispatches.push(1); },
    lookup,
    uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => new Date('2026-12-03T12:00:00Z'),
    log: o => logs.push(JSON.stringify(o)),
  });
  const call = (method, path, body, headers = {}) => handler({ requestContext: { http: { method, sourceIp: '198.51.100.7' } }, rawPath: path, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { handler, call, store, queue, logs, encryptCalls, dispatches };
}
const task = (over = {}) => ({ url: 'https://httpbin.org/forms/post', goal: 'Fill in the form and submit it', expected: { text: '"custname": "Ada"' }, stacks: ['playwright', 'axtree'], provider: 'anthropic', apiKey: KEY, ...over });
const body = r => JSON.parse(r.body);
const everything = h => [...h.store.values(), ...h.queue, ...h.logs].join('\n');

describe('job flow', () => {
  test('a valid task queues one job per stack, encrypts the key per job, and dispatches', async () => {
    const h = harness();
    const r = await h.call('POST', '/jobs', task());
    expect(r.statusCode).toBe(202);
    const b = body(r);
    expect(b.queued.map(q => q.stack)).toEqual(['playwright', 'axtree']);
    expect(b.model).toBe('claude-sonnet-5-5');
    expect(b.queued[0].receiptUrl).toBe(`/receipts/${b.queued[0].jobId}`);
    expect(h.queue).toHaveLength(2);
    const msg = JSON.parse(h.queue[0]);
    expect(msg).toMatchObject({ kind: 'task', stack: 'playwright', provider: 'anthropic', model: 'claude-sonnet-5-5', url: 'https://httpbin.org/forms/post' });
    expect(Buffer.from(msg.keyCiphertext, 'base64').toString()).toBe(`ENC(${msg.jobId})`);
    expect(h.encryptCalls).toEqual(b.queued.map(q => ({ purpose: 'mieruka-visitor-key', jobId: q.jobId })));   // bound to each job
    expect(JSON.parse(h.store.get(`jobs/${msg.jobId}.json`))).toMatchObject({ status: 'queued', stack: 'playwright' });
    expect(h.dispatches).toHaveLength(1);
    const status = await h.call('GET', `/api/jobs/x`.replace('/api', ''), undefined);
    expect(status.statusCode).toBe(404);
    expect((await h.call('GET', `/jobs/${msg.jobId}`)).statusCode).toBe(200);
  });
  test('input checks name the problem', async () => {
    const h = harness();
    const cases = [
      [{ goal: '' }, /goal is required/], [{ expected: {} }, /expected end-state is required/], [{ stacks: ['no-such-stack'] }, /stacks must be/],
      [{ provider: 'other' }, /provider must be/], [{ apiKey: 'nope' }, /malformed/], [{ apiKey: 'sk-proj-' + 'x'.repeat(40) }, /starts with sk-ant-/],
      [{ expected: { url: 'ftp://x' } }, /expected.url/],
    ];
    for (const [over, re] of cases) { const r = await h.call('POST', '/jobs', task(over)); expect(r.statusCode).toBe(400); expect(body(r).error).toMatch(re); }
    expect(h.queue).toHaveLength(0);
  });
  test('a visitor may choose any model the provider offers (the list in providers.js); others are refused for everyone', async () => {
    const h = harness();
    const r = await h.call('POST', '/jobs', task({ model: 'claude-haiku-5-5', stacks: ['playwright'] }));
    expect(r.statusCode).toBe(202);
    expect(JSON.parse(h.queue[0]).model).toBe('claude-haiku-5-5');
    expect((await h.call('POST', '/jobs', task({ model: 'claude-haiku-4-5-20251001' }), { 'x-mieruka-operator': OPERATOR })).statusCode).toBe(400);
  });
  test('only POST /jobs writes; other methods are 405 and unknown paths 404', async () => {
    const h = harness();
    expect((await h.call('GET', '/jobs')).statusCode).toBe(200);        // the in-flight list (read-only)
    expect((await h.call('PUT', '/jobs')).statusCode).toBe(405);
    expect((await h.call('DELETE', '/jobs/00000000-0000-4000-8000-000000000001')).statusCode).toBe(405);
    expect((await h.call('PUT', '/receipts/00000000-0000-4000-8000-000000000001')).statusCode).toBe(405);
    expect((await h.call('GET', '/stacks')).statusCode).toBe(404);
    expect((await h.call('GET', '/receipts/../jobs/x')).statusCode).toBe(404);
  });
});

describe('egress refusals before launch', () => {
  test.each([
    ['http://169.254.169.254/latest/meta-data/', /link-local/],
    ['http://localhost:8080/', /loopback/],
    ['http://10.0.0.5/', /private/],
    ['http://192.168.1.1/admin', /private/],
  ])('%s is refused, nothing is queued, and an INVALID receipt is recorded per stack', async (url, re) => {
    const h = harness();
    const r = await h.call('POST', '/jobs', task({ url }));
    expect(r.statusCode).toBe(422);
    expect(body(r).error).toMatch(re);
    expect(h.queue).toHaveLength(0);
    expect(h.encryptCalls).toHaveLength(0);      // the key is not even encrypted for a refused task
    const ids = body(r).receipts.map(x => x.id);
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      const rec = JSON.parse(h.store.get(`receipts/${id}.json`));
      expect(rec.status).toBe('invalid');
      expect(rec.receipt.stacks[0]).toMatchObject({ status: 'INVALID', success: false });
      expect(rec.receipt.stacks[0].invalidReason).toMatch(re);
    }
  });
  test('a public-looking name that resolves to a private address is refused', async () => {
    const h = harness({ lookup: async () => [{ address: '10.1.2.3', family: 4 }] });
    const r = await h.call('POST', '/jobs', task({ url: 'https://internal.example.com/' }));
    expect(r.statusCode).toBe(422);
    expect(body(r).error).toMatch(/resolves to 10\.1\.2\.3 is private/);
  });
});

describe('per-visitor daily run cap', () => {
  test('each stack is one run; the run that would pass the cap is recorded as limit-stopped with the cap named', async () => {
    const h = harness({ quota: 3 });
    expect((await h.call('POST', '/jobs', task())).statusCode).toBe(202);                  // 2 runs
    const r = await h.call('POST', '/jobs', task());                                        // 2 more: over 3
    expect(r.statusCode).toBe(429);
    expect(body(r).stoppedBy).toBe('per-visitor daily run cap (3 runs per day)');
    const rec = JSON.parse(h.store.get(`receipts/${body(r).receipts[0].id}.json`));
    expect(rec).toMatchObject({ status: 'limit-stopped', limitStopped: true, stoppedBy: 'per-visitor daily run cap (3 runs per day)', reason: 'Stopped by the per-visitor daily run cap (3 runs per day) before the goal was reached.' });
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }))).statusCode).toBe(202);  // 1 more fits
    expect(h.queue).toHaveLength(3);
  });
  test('behind the site, the visitor is the client IP the proxy vouches for; a forged header without the secret is ignored', async () => {
    const h = harness({ quota: 1 });
    const viaProxy = ip => ({ 'x-mieruka-proxy': 'proxy-secret', 'x-mieruka-client-ip': ip });
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }), viaProxy('203.0.113.1'))).statusCode).toBe(202);
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }), viaProxy('203.0.113.2'))).statusCode).toBe(202);
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }), viaProxy('203.0.113.1'))).statusCode).toBe(429);
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }), { 'x-mieruka-client-ip': '203.0.113.9' })).statusCode).toBe(202);  // counted as the source IP
    expect((await h.call('POST', '/jobs', task({ stacks: ['glazyr'] }), { 'x-mieruka-client-ip': '203.0.113.10' })).statusCode).toBe(429);
  });
});

describe('key non-persistence at intake', () => {
  test('the key appears in no stored object, no queued message, no log line and no response', async () => {
    const h = harness({ quota: 3 });
    const responses = [];
    responses.push(await h.call('POST', '/jobs', task()));
    responses.push(await h.call('POST', '/jobs', task({ url: 'http://169.254.169.254/' })));
    responses.push(await h.call('POST', '/jobs', task()));            // over the cap
    responses.push(await h.call('POST', '/jobs', task({ goal: '' }))); // invalid input
    const all = everything(h) + responses.map(r => r.body).join('\n');
    expect(all).not.toContain(KEY);
    for (let i = 0; i + 12 <= KEY.length; i += 6) expect(all).not.toContain(KEY.slice(i, i + 12));
  });
  test('a rejected key is never echoed in the error', async () => {
    const h = harness();
    const wrong = 'sk-proj-' + 'Q'.repeat(48);
    const r = await h.call('POST', '/jobs', task({ apiKey: wrong }));
    expect(r.statusCode).toBe(400);
    expect(body(r).error).toMatch(/starts with sk-ant-/);
    expect(r.body).not.toContain(wrong);
    expect(validateJobBody(task({ apiKey: wrong })).problem).not.toContain(wrong);
  });
});
