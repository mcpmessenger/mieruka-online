// hosted.mjs — GET /receipts/<id> for hosted runs (committed receipts are static files and match first)
// and GET /hosted (the hosted runs index). Read-only: it fetches records from the job intake and renders them.
//
// A receipt address for a job that exists but has not finished shows the job's live status and refreshes
// itself until the receipt lands. "Not found" is only for an ID with neither a receipt nor an unfinished job.
import { renderHostedReceipt, renderHostedIndex, renderHostedNotFound, renderHostedPending, renderHostedEnded, resultSummary, endedSummary, renderAgentSuite, IN_FLIGHT } from './render-hosted.js';
import { AGENT_SUITE_INDEX } from './agent-suite-index.js';
import { stackLabel } from './data.js';

const API = (process.env.MIERUKA_API_URL || '').replace(/\/+$/, '');
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };

function html(res, status, body) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(SEC)) res.setHeader(k, v);
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

const getJson = async (p, fetchImpl) => {
  const r = await fetchImpl(`${API}${p}`, { signal: AbortSignal.timeout(10_000) });
  return { status: r.status, ok: r.ok, body: r.ok ? await r.json() : null };
};

function json(res, status, obj) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(SEC)) res.setHeader(k, v);
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

export function createHostedHandler({ fetchImpl = globalThis.fetch } = {}) {
  /**
   * GET /api/jobs/<id>/result — the inline result for a /run card: the receipt's figures when it has
   * landed, the live status while the job is in flight, the stated reason if it ended without a receipt.
   */
  async function result(id, res) {
    if (!id || !ID_RE.test(id)) return json(res, 404, { error: 'not found' });
    try {
      const r = await getJson(`/receipts/${id}`, fetchImpl);
      if (r.ok) return json(res, 200, resultSummary(r.body, id));
      if (r.status !== 404) return json(res, 502, { error: 'the run store is unreachable' });
      const j = await getJson(`/jobs/${id}`, fetchImpl);
      if (j.ok && j.body) {
        if (IN_FLIGHT.includes(j.body.status)) return json(res, 200, { id, status: j.body.status, final: false });
        if (!j.body.receiptId && typeof j.body.error === 'string' && j.body.error) {
          return json(res, 200, { id, status: j.body.status, final: true, verdict: 'FAIL', stack: j.body.stack ?? null, stackLabel: stackLabel(j.body.stack ?? ''), servedTokens: null, modelTokens: null, durationMs: null,
            expected: j.body.task?.expected ?? null, failed: true, failureHtml: endedSummary(j.body), receiptUrl: `/receipts/${id}` });
        }
      }
      return json(res, 404, { error: 'not found' });
    } catch {
      return json(res, 502, { error: 'the run store is unreachable' });
    }
  }

  return async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.setHeader('allow', 'GET, HEAD'); return res.end(); }
    const params = new URL(req.url, 'http://x').searchParams;
    const id = params.get('id');
    if (params.get('format') === 'result') return result(id, res);
    if (params.get('page') === 'agent-suite') {
      // every figure from the receipts themselves; an unreadable receipt leaves its cell out
      const ids = [...new Set(AGENT_SUITE_INDEX.cells.map(c => c.receiptId).filter(x => ID_RE.test(x)))];
      // at most 3 reads at once (the intake runs at most 5 at once); a throttled or failed read is retried twice
      const one = async x => {
        for (let i = 0; i < 3; i++) {
          try { const r = await getJson(`/receipts/${x}`, fetchImpl); if (r.ok) return [x, r.body]; if (r.status === 404) return [x, null]; } catch { /* retried */ }
          await new Promise(ok => setTimeout(ok, 400 * (i + 1)));
        }
        return [x, null];
      };
      const got = [];
      for (let i = 0; i < ids.length; i += 3) got.push(...await Promise.all(ids.slice(i, i + 3).map(one)));
      return html(res, 200, renderAgentSuite(AGENT_SUITE_INDEX, Object.fromEntries(got)));
    }
    try {
      if (!id) {
        const [rec, act] = await Promise.all([getJson('/receipts', fetchImpl).catch(() => null), getJson('/jobs', fetchImpl).catch(() => null)]);
        return html(res, 200, renderHostedIndex(rec?.body?.receipts ?? [], act?.body?.jobs ?? []));
      }
      if (!ID_RE.test(id)) return html(res, 404, renderHostedNotFound(id));
      const r = await getJson(`/receipts/${id}`, fetchImpl);
      if (r.ok) return html(res, 200, renderHostedReceipt(r.body, id));
      if (r.status !== 404) return html(res, 502, renderHostedNotFound(id));
      const j = await getJson(`/jobs/${id}`, fetchImpl);
      if (j.ok && j.body) {
        if (IN_FLIGHT.includes(j.body.status)) return html(res, 200, renderHostedPending(j.body, id));
        // ended without a receipt but with a stated reason (queue timeout, or the box died): say so
        if (!j.body.receiptId && typeof j.body.error === 'string' && j.body.error) return html(res, 200, renderHostedEnded(j.body, id));
        // a finished job whose receipt is filed under another id (edition runs file by the harness run id)
        if (j.body.receiptId && j.body.receiptId !== id && ID_RE.test(j.body.receiptId)) {
          res.statusCode = 302; res.setHeader('location', `/receipts/${j.body.receiptId}`); res.setHeader('cache-control', 'no-store'); return res.end();
        }
      }
      return html(res, 404, renderHostedNotFound(id));
    } catch {
      return html(res, 502, renderHostedNotFound(id ?? ''));
    }
  };
}

export default createHostedHandler();
