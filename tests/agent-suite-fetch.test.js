// /agent-suite reads its receipts at most 3 at a time and retries a throttled read, so every indexed cell renders
// (the intake runs at most 5 requests at once; 12 parallel reads were throttled and dropped cells).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { AGENT_SUITE_INDEX } from '../app/public/agent-suite-index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let createHostedHandler;
beforeAll(async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mieruka-suite-func-'));
  fs.copyFileSync(path.join(ROOT, 'app', 'public', 'functions', 'hosted.mjs'), path.join(d, 'index.mjs'));
  for (const f of ['render-hosted.js', 'render.js', 'data.js', 'agent-suite-index.js']) fs.copyFileSync(path.join(ROOT, 'app', 'public', f), path.join(d, f));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ type: 'module' }));
  ({ createHostedHandler } = await import(path.join(d, 'index.mjs')));
});

test('every indexed cell renders even when the intake throttles, and reads never exceed 3 at once', async () => {
  let inFlight = 0, peak = 0;
  const seen = {};
  const rec = id => ({ kind: 'task', status: 'done', stack: 'glazyr', agent: { provider: 'google', model: 'gemini-3.5-flash', turns: 1, modelUsage: { input: 1, output: 1 }, retries: [] },
    verifier: { verdict: 'PASS', reason: 'ok', evidence: { checks: [] } }, results: [{ success: true, tokensTotal: 10 }], receipt: { stacks: [{ stack: 'glazyr', tokensTotal: 10, latencyMs: 1, success: true }] }, _id: id });
  const fetchImpl = async url => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    const id = url.split('/receipts/')[1];
    seen[id] = (seen[id] ?? 0) + 1;
    inFlight--;
    if (seen[id] === 1) return { status: 429, ok: false, json: async () => ({}) };   // the first read of each receipt is throttled
    return { status: 200, ok: true, json: async () => rec(id) };
  };
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
  await createHostedHandler({ fetchImpl })({ method: 'GET', url: '/hosted?page=agent-suite' }, res);
  expect(peak).toBeLessThanOrEqual(3);
  for (const c of AGENT_SUITE_INDEX.cells) expect(res.body).toContain(`href="/receipts/${c.receiptId}"`);
  expect(AGENT_SUITE_INDEX.cells).toHaveLength(12);
});
