/**
 * intake.mjs — the hosted job intake (AWS Lambda behind a function URL; the Vercel site proxies to it).
 *
 *   POST /jobs            { url, goal, expected: { text?, url? }, stacks: [...], provider, apiKey }
 *   GET  /jobs/<id>       job status (no key material)
 *   GET  /receipts/<id>   a hosted receipt record
 *   GET  /receipts        recent hosted receipt ids
 *
 * The visitor's key is encrypted with KMS (bound to the job id) before it is queued and is otherwise
 * held only in this function's memory for the request. It is never written to S3, a log or a response.
 * A target that is private, loopback or link-local (or resolves to one) is refused before anything is
 * queued, and the refusal is recorded as an INVALID receipt for each requested stack.
 * Guardrails here: per-visitor daily run cap (hashed IP), and the model list (harness/hosted/providers.js MODELS):
 * a job names one of its provider's offered models, or none (the provider default).
 * The per-run token and wall-clock caps and the concurrent-box cap are enforced on the box and by the
 * dispatcher.
 */
import crypto from 'crypto';
import { checkTarget, TargetRefused } from '../../harness/hosted/targets.js';
import { keyShapeProblem, PROVIDERS, redact, resolveModel, publicModelList } from '../../harness/hosted/providers.js';
import { invalidStackReceipt } from '../../harness/intake.js';
import { TASKS as SUITE_TASKS, SUITE_STACKS } from '../../harness/hosted/agent-suite.js';
/** Operator-set labels for the key a run used (a label only; the key itself is never recorded). */
export const KEY_LABELS = ['paid', 'free-1', 'free-2'];

export const TASK_STACKS = ['playwright', 'glazyr', 'axtree', 'cdp', 'browser-use', 'stagehand'];
/** Browser Use is unlisted until the runner image that can run it passes acceptance: a visitor's request for it is
 *  refused; an operator launch (acceptance runs) is accepted. Keep equal to app/public/data.js BROWSER_USE_LISTED. */
export const BROWSER_USE_LISTED = true;
export const UNLISTED_PROBLEM = 'browser-use is not available yet (its runner image has not passed acceptance)';
/** Stacks not yet offered to visitors (their runner image has not passed acceptance): an operator launch is accepted.
 *  Keep equal to app/public/data.js UNLISTED_STACKS. */
export const UNLISTED_STACKS = [];   // Stagehand passed acceptance 2026-12-08 (receipt 1cd9f460)
export const unlistedProblem = s => `${s} is not available yet (its runner image has not passed acceptance)`;
/** Stacks that run on some providers only (the Stagehand stack's client-side model hook is implemented for Gemini). */
export const STACK_PROVIDERS = { stagehand: ['google'] };
export const DISCLOSURE = 'Hosted runs load first-party resources only; cross-host subresources are blocked by egress policy.';
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
export const IN_FLIGHT = ['queued', 'running', 'verifying'];
export const ACTIVE_WINDOW_MS = 3 * 60 * 60_000;
export const QUEUE_TIMEOUT_MINUTES = 45;
export const DEFAULT_DAILY_CAP = 50;
/** A run the per-visitor daily cap refused: not a stack failure, never scored, compared, totalled or put in an edition. */
export const LIMIT_STOPPED = 'limit-stopped';
export const dailyCapName = n => `per-visitor daily run cap (${n} runs per day)`;
export const limitStoppedSentence = n => `Stopped by the ${dailyCapName(n)} before the goal was reached.`;   // the sweeper's QueueTimeoutMinutes (infra/compute.yaml)
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function json(status, body, extra = {}) {
  return { statusCode: status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }, body: JSON.stringify(body) };
}

/** Validate a POST /jobs body. Returns { job } or { problem }. The key is returned separately. */
export function validateJobBody(b) {
  if (!b || typeof b !== 'object') return { problem: 'the body must be a JSON object' };
  const goal = typeof b.goal === 'string' ? b.goal.trim() : '';
  if (!goal || goal.length > 500) return { problem: 'goal is required (1-500 characters)' };
  const exp = b.expected ?? {};
  const text = typeof exp.text === 'string' ? exp.text.trim() : '';
  const url = typeof exp.url === 'string' ? exp.url.trim() : '';
  if (!text && !url) return { problem: 'expected end-state is required: expected.text (what the finished page shows) and/or expected.url' };
  if (text.length > 300) return { problem: 'expected.text is at most 300 characters' };
  if (url) { try { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol)) throw 0; } catch { return { problem: 'expected.url must be an http(s) URL' }; } }
  const stacks = Array.isArray(b.stacks) ? [...new Set(b.stacks)] : [];
  if (!stacks.length || stacks.some(s => !TASK_STACKS.includes(s))) return { problem: `stacks must be one or more of ${TASK_STACKS.join(', ')}` };
  if (!PROVIDERS.includes(b.provider)) return { problem: `provider must be one of ${PROVIDERS.join(', ')}` };
  const narrow = stacks.find(s => STACK_PROVIDERS[s] && !STACK_PROVIDERS[s].includes(b.provider));
  if (narrow) return { problem: `the ${narrow} stack runs on ${STACK_PROVIDERS[narrow].join(', ')} models only in this build` };
  const keyProblem = keyShapeProblem(b.provider, b.apiKey);
  if (keyProblem) return { problem: keyProblem };
  if (typeof b.url !== 'string' || b.url.length > 2000) return { problem: 'url (the start URL) is required' };
  return { job: { url: b.url.trim(), goal, expected: { ...(text ? { text } : {}), ...(url ? { url } : {}) }, stacks, provider: b.provider } };
}

/**
 * @param {{ env: object, put: Function, get: Function, list: Function, send: Function, encrypt: Function,
 *           bumpQuota: Function, dispatch: Function, lookup?: Function, now?: Function, uuid?: Function, log?: Function }} deps
 */
export function createIntake(deps) {
  const { env, put, get, list, send, encrypt, bumpQuota, dispatch } = deps;
  const now = deps.now ?? (() => new Date());
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const log = deps.log ?? (o => console.log(JSON.stringify(o)));
  const dailyCap = Number(env.DAILY_CAP ?? DEFAULT_DAILY_CAP);

  const record = (id, rec) => put(`receipts/${id}.json`, JSON.stringify(rec, null, 2));
  const unscoredRecord = (stack, job, model, status, reason, extra) => {
    const id = uuid();
    const at = now().toISOString();
    const receipt = { runId: id, scenarioId: 'task', model, generatedAt: at, winner: 'none', stacks: [invalidStackReceipt(stack, reason, 0)] };
    return { id, rec: { recordVersion: 1, jobId: id, kind: 'task', hosted: true, disclosure: DISCLOSURE, stack, scenarioId: 'task', status, ...extra, task: { url: job.url, goal: job.goal, expected: job.expected }, agent: { provider: job.provider, model }, receipt, results: [], startedAt: at, finishedAt: at } };
  };

  async function postJobs(event) {
    let body;
    try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')); } catch { return json(400, { error: 'the body must be JSON' }); }
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    if (body) body.apiKey = apiKey;
    const h = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, val]) => [k.toLowerCase(), val]));
    const operator = env.OPERATOR_TOKEN_SHA256 && h['x-mieruka-operator'] && safeEqual(sha256(h['x-mieruka-operator']), env.OPERATOR_TOKEN_SHA256);
    // agent-suite runs (harness/hosted/agent-suite.js): operator launches only; the task text comes from the definition alone
    let suiteTask = null, keyLabel = null;
    if (body && typeof body === 'object' && body.suiteTask !== undefined) {
      if (!operator) return json(403, { error: 'agent-suite runs are operator launches only' });
      const def = SUITE_TASKS[body.suiteTask];
      if (!def) return json(400, { error: `suiteTask must be one of ${Object.keys(SUITE_TASKS).join(', ')}` });
      if (!Array.isArray(body.stacks) || !body.stacks.every(s => SUITE_STACKS.includes(s))) return json(400, { error: `agent-suite stacks must be among ${SUITE_STACKS.join(', ')}` });
      body.url = def.url; body.goal = def.goal;
      body.expected = def.expected.url ? { url: def.expected.url } : { text: def.expected.reference };   // for the shape check only
      suiteTask = def.id;
    }
    if (body && typeof body === 'object' && body.keyLabel !== undefined) {
      if (!operator) return json(403, { error: 'a key label is set by operator launches only' });
      if (!KEY_LABELS.includes(body.keyLabel)) return json(400, { error: `keyLabel must be one of ${KEY_LABELS.join(', ')}` });
      keyLabel = body.keyLabel;
    }
    const v = validateJobBody(body);
    if (v.problem) return json(400, { error: redact(v.problem, apiKey) });
    const job = v.job;
    if (suiteTask) job.expected = SUITE_TASKS[suiteTask].expected;
    if (!BROWSER_USE_LISTED && !operator && job.stacks.includes('browser-use')) { log({ route: 'POST /jobs', outcome: 'unlisted-stack' }); return json(400, { error: UNLISTED_PROBLEM }); }
    const unlisted = operator ? null : job.stacks.find(s => UNLISTED_STACKS.includes(s));
    if (unlisted) { log({ route: 'POST /jobs', outcome: 'unlisted-stack' }); return json(400, { error: unlistedProblem(unlisted) }); }
    // the chosen model, or the provider default when none is chosen; a model the provider does not offer is
    // refused here, before anything is queued (the runner never substitutes one model for another)
    const chosen = resolveModel(job.provider, body.model);
    if (chosen.problem) return json(400, { error: chosen.problem });
    const model = chosen.model;

    // refuse private targets before anything is queued; record the refusal for each requested stack
    try { await checkTarget(job.url, deps.lookup ? { lookup: deps.lookup } : {}); }
    catch (e) {
      if (!(e instanceof TargetRefused)) throw e;
      const reason = `refused before launch: ${e.reason}`;
      const ids = [];
      for (const stack of job.stacks) {
        const { id, rec } = unscoredRecord(stack, job, model, 'invalid', reason, { refusal: e.reason });
        await record(id, rec); ids.push(id);
      }
      log({ route: 'POST /jobs', outcome: 'refused', stacks: job.stacks.length });
      return json(422, { error: reason, refused: true, receipts: ids.map(id => ({ id, receiptUrl: `/receipts/${id}` })) });
    }

    // per-visitor daily run cap (each stack is one run), not applied to operator launches
    if (!operator) {
      const day = now().toISOString().slice(0, 10);
      const visitor = visitorOf(event, h);
      const ok = await bumpQuota(`${visitor}#${day}`, job.stacks.length, dailyCap, Math.floor(now().getTime() / 1000) + 2 * 86400);
      if (!ok) {
        // limit-stopped: not a stack failure; recorded so the visitor has a receipt, never scored or compared
        const cap = dailyCapName(dailyCap);
        const sentence = limitStoppedSentence(dailyCap);
        const ids = [];
        for (const stack of job.stacks) { const { id, rec } = unscoredRecord(stack, job, model, LIMIT_STOPPED, sentence, { stoppedBy: cap, limitStopped: true, reason: sentence }); await record(id, rec); ids.push(id); }
        log({ route: 'POST /jobs', outcome: 'daily-cap', stacks: job.stacks.length });
        return json(429, { error: `${sentence} Try again tomorrow (UTC).`, stoppedBy: cap, limitStopped: true, quota: await quotaFor(event, h), receipts: ids.map(id => ({ id, receiptUrl: `/receipts/${id}` })) });
      }
    }

    const jobs = [];
    for (const stack of job.stacks) {
      const jobId = uuid();
      const keyCiphertext = await encrypt(apiKey, { purpose: 'mieruka-visitor-key', jobId });
      await put(`jobs/${jobId}.json`, JSON.stringify({ jobId, kind: 'task', status: 'queued', stack, provider: job.provider, model, task: { url: job.url, goal: job.goal, expected: job.expected }, queuedAt: now().toISOString(), operator: Boolean(operator), ...(suiteTask ? { suiteTask } : {}), ...(keyLabel ? { keyLabel } : {}) }));
      await send(JSON.stringify({ jobId, kind: 'task', stack, url: job.url, goal: job.goal, expected: job.expected, provider: job.provider, model, keyCiphertext, ...(suiteTask ? { suiteTask } : {}), ...(keyLabel ? { keyLabel } : {}) }));
      jobs.push({ jobId, stack, receiptUrl: `/receipts/${jobId}`, statusUrl: `/api/jobs/${jobId}` });
    }
    await dispatch().catch(() => {});   // the dispatcher also runs every minute
    log({ route: 'POST /jobs', outcome: 'queued', stacks: job.stacks.length, operator: Boolean(operator) });
    return json(202, { queued: jobs, model, disclosure: DISCLOSURE, quota: await quotaFor(event, h) });
  }

  /** The visitor behind a request: the client IP the proxy vouches for, else the source IP; kept only as a salted hash. */
  function visitorOf(event, h) {
    const proxied = env.PROXY_SECRET_SHA256 && h['x-mieruka-proxy'] && safeEqual(sha256(h['x-mieruka-proxy']), env.PROXY_SECRET_SHA256);
    const ip = (proxied && h['x-mieruka-client-ip']) || event.requestContext?.http?.sourceIp || 'unknown';
    return sha256(`${env.IP_SALT}|${ip}`);
  }

  /** The same counter the cap enforces, read for the runs-left line on /run. */
  async function quotaFor(event, h) {
    if (!deps.getQuota) return null;
    const day = now().toISOString().slice(0, 10);
    const used = Math.max(0, Number(await deps.getQuota(`${visitorOf(event, h)}#${day}`)) || 0);
    return { limit: dailyCap, used: Math.min(used, dailyCap), remaining: Math.max(0, dailyCap - used), day };
  }

  /**
   * Jobs still in flight (queued, running, verifying), for /hosted. Only records changed in the last
   * ACTIVE_WINDOW_MS are considered: a box is destroyed within 35 minutes, and a job queued longer than
   * the window is shown by its own status page, not here. Each entry carries public fields only.
   */
  async function activeJobs() {
    if (!deps.listJobs) return [];
    const recent = (await deps.listJobs(now().getTime() - ACTIVE_WINDOW_MS)).slice(0, 100);
    const docs = await Promise.all(recent.map(async o => { try { return JSON.parse(await get(`jobs/${o.id}.json`) ?? 'null'); } catch { return null; } }));
    return docs.filter(d => d && IN_FLIGHT.includes(d.status) && ID_RE.test(d.jobId ?? ''))
      .map(d => ({ jobId: d.jobId, kind: d.kind ?? null, status: d.status, stack: d.stack ?? null, scenarioId: d.scenarioId ?? null, queuedAt: d.queuedAt ?? null, startedAt: d.startedAt ?? null, updatedAt: d.updatedAt ?? null }));
  }

  return async function handler(event) {
    const method = event.requestContext?.http?.method ?? 'GET';
    const path = (event.rawPath ?? '/').replace(/\/+$/, '') || '/';
    try {
      if (path === '/jobs') {
        if (method === 'POST') return await postJobs(event);
        if (method === 'GET') return json(200, { jobs: await activeJobs() });
        return json(405, { error: 'method not allowed' }, { allow: 'GET, POST' });
      }
      let m = path.match(/^\/jobs\/([^/]+)$/);
      if (m) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' }, { allow: 'GET' });
        if (!ID_RE.test(m[1])) return json(404, { error: 'not found' });
        const doc = await get(`jobs/${m[1]}.json`);
        if (!doc) return json(404, { error: 'not found' });
        const job = JSON.parse(doc);
        // a queued job carries the dispatcher's last decision, so its status page can say why it is waiting
        if (job.status === 'queued') {
          let d = null;
          try { d = JSON.parse(await get('dispatch/state.json') ?? 'null'); } catch { d = null; }
          job.dispatch = d ? { at: d.at ?? null, waiting: d.waiting ?? null, boxes: d.boxes ?? null, booting: d.booting ?? null, max: d.max ?? null, newestBoxAt: d.newestBoxAt ?? null, launchError: d.launchError ?? null } : null;
          job.queueTimeoutMinutes = QUEUE_TIMEOUT_MINUTES;
        }
        return json(200, job);
      }
      if (path === '/models') return method === 'GET' ? json(200, publicModelList()) : json(405, { error: 'method not allowed' }, { allow: 'GET' });
      if (path === '/quota') {
        if (method !== 'GET') return json(405, { error: 'method not allowed' }, { allow: 'GET' });
        const h = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, val]) => [k.toLowerCase(), val]));
        return json(200, { quota: await quotaFor(event, h) });
      }
      if (path === '/receipts') return method === 'GET' ? json(200, { receipts: await list() }) : json(405, { error: 'method not allowed' }, { allow: 'GET' });
      m = path.match(/^\/receipts\/([^/]+)$/);
      if (m) {
        if (method !== 'GET') return json(405, { error: 'method not allowed' }, { allow: 'GET' });
        if (!ID_RE.test(m[1])) return json(404, { error: 'not found' });
        const doc = await get(`receipts/${m[1]}.json`);
        return doc ? json(200, JSON.parse(doc)) : json(404, { error: 'not found' });
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      log({ route: `${method} ${path}`, outcome: 'error', error: String(e.message).slice(0, 200) });
      return json(500, { error: 'internal error' });
    }
  };
}
