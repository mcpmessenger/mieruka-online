/**
 * agent-suite.js — the hosted agent suite (agent-suite-v1, defined 2026-12-08, docs/agent-suite/2026-12-08-agent-suite-v1.md).
 *
 * Agent versions of two committed scripted scenarios. A model drives every stack through the same agent loop (or the
 * stack's own agent), with the same model, caps and task text. These runs are a separate dataset from the committed
 * scripted table (app/state/runs.json) and are never merged with it.
 *
 *   A1  agent form submit (agent version of S1)   verifier httpbin-echo/v1
 *   A4  agent extraction (agent version of S4)    verifier wiki-lead/v1
 *   A2  not defined yet (multi-fact research needs a multi-fact verifier first)
 *   S3  no agent version: an agent loop cannot be killed and resumed mid-flight
 *
 * A suite job names only its task id. The intake fills in the URL, goal and expected end state from this file, so a
 * task cannot be changed per run. The caps are the hosted task caps (infra/box/supervisor.mjs CAPS.task), the same
 * for every stack.
 */

export const SUITE_ID = 'agent-suite-v1';
export const SUITE_DATE = '2026-12-08';
export const SUITE_STACKS = ['glazyr', 'playwright', 'axtree', 'cdp', 'browser-use', 'stagehand'];
export const SUITE_CAPS = { tokens: 200_000, wallClockMs: 600_000, maxTurns: 40 };   // = CAPS.task on the box
export const S3_CANNOT = 'Cannot attempt \u2014 agent loops cannot be killed and resumed mid-flight';

/** A1: the values the agent must submit, and the httpbin form field each one lands in. */
export const A1_FIELDS = {
  custname: 'Ada Lovelace',
  custtel: '555-0100',
  custemail: 'ada@example.com',
  size: 'medium',
  topping: 'mushroom',
  comments: 'Leave at the door',
};

export const TASKS = {
  A1: {
    id: 'A1', name: 'Agent form submit', scenarioOf: 'S1', verifier: 'httpbin-echo/v1',
    url: 'https://httpbin.org/forms/post',
    goal: 'On this pizza order form, enter exactly these values: Customer name "Ada Lovelace"; Telephone "555-0100"; '
      + 'E-mail address "ada@example.com"; Pizza Size "Medium"; Pizza Toppings "Mushroom" (select only this topping); '
      + 'Delivery instructions "Leave at the door". Leave the preferred delivery time empty. Then submit the order, '
      + 'and stop on the page that shows the submitted order.',
    expected: { url: 'https://httpbin.org/post', fields: A1_FIELDS },
  },
  A4: {
    id: 'A4', name: 'Agent extraction', scenarioOf: 'S4', verifier: 'wiki-lead/v1',
    url: 'https://en.wikipedia.org/wiki/Plain_text',
    goal: 'Read this Wikipedia article and give its opening paragraph (the first paragraph of the article text), '
      + 'word for word, as your finish summary. Do not summarise, shorten or reword it.',
    expected: { reference: 'the opening paragraph of https://en.wikipedia.org/wiki/Plain_text, fetched by the verifier at verification time' },
  },
};
export const TASK_IDS = Object.keys(TASKS);

// ── A1: httpbin-echo/v1 ─────────────────────────────────────────────────────────────────────────────────────
/**
 * PASS when both hold:
 *   1. the final page (read from the browser itself, page-state/v2) is https://httpbin.org/post: the echo exists only
 *      after the form is submitted, never on an earlier page
 *   2. the echo's "form" object holds every A1 field with exactly its value (surrounding whitespace ignored, case
 *      kept), and topping is the single value "mushroom" (an extra topping is a miss)
 */
export function parseEcho(text) {
  const t = String(text ?? '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}
export function verifyA1(pageState) {
  const finalUrl = pageState?.url ?? null;
  let onPost = false;
  try { const u = new URL(finalUrl); onPost = u.protocol === 'https:' && u.host === 'httpbin.org' && u.pathname.replace(/\/+$/, '') === '/post'; } catch { onPost = false; }
  const echo = onPost ? parseEcho(pageState?.text) : null;
  const form = echo && typeof echo.form === 'object' && echo.form ? echo.form : null;
  const checks = [{ kind: 'url', expected: TASKS.A1.expected.url, actual: finalUrl, found: onPost }];
  for (const [field, want] of Object.entries(A1_FIELDS)) {
    const got = form ? form[field] : undefined;
    const observed = got === undefined ? null : got;
    const ok = typeof got === 'string' && got.trim() === want;
    checks.push({ kind: 'field', field, expected: want, observed, found: ok });
  }
  const missed = checks.filter(c => !c.found);
  const reason = !missed.length ? 'the /post echo shows every submitted value as specified'
    : !onPost ? `the final URL is ${finalUrl ?? 'unknown'}, expected ${TASKS.A1.expected.url} (the form was not submitted)`
    : !form ? 'the final page is /post but holds no readable form echo'
    : missed.map(c => `${c.field}: expected ${JSON.stringify(c.expected)}, observed ${JSON.stringify(c.observed)}`).join('; ');
  return { verdict: missed.length ? 'FAIL' : 'PASS', reason, evidence: { finalUrl, checks, echoForm: form, pageExcerpt: String(pageState?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 600) } };
}

// ── A4: wiki-lead/v1 ────────────────────────────────────────────────────────────────────────────────────────
export const A4_REFERENCE_URL = 'https://en.wikipedia.org/w/api.php?action=query&prop=extracts%7Cinfo&exintro=1&explaintext=1&redirects=1&format=json&formatversion=2&titles=Plain_text';
/**
 * The match rule, fixed before any run. Both texts are normalised:
 *   Unicode NFKC; lower case; citation markers removed ([1], [a], [citation needed], [note 1]); every character that
 *   is not a letter or a digit becomes a space; runs of spaces collapse to one.
 * PASS when the normalised reference paragraph is contained in the normalised answer (the agent's finish summary),
 * and the reference is at least 20 words long. A paraphrase, a shortened paragraph or a different paragraph is a miss.
 */
export function normalizeA4(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/\[\s*(?:\d+|[a-z]|citation needed|note \d+|nb \d+)\s*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}
/** The article's opening paragraph from the Wikipedia API answer: the first non-empty paragraph of the intro extract. */
export function referenceFromApi(json) {
  const page = json?.query?.pages?.[0];
  const intro = String(page?.extract ?? '');
  const para = intro.split(/\n+/).map(s => s.trim()).find(s => s.length > 0) ?? '';
  return { paragraph: para, title: page?.title ?? null, revision: page?.lastrevid ?? null };
}
export async function fetchA4Reference({ fetchImpl = fetch } = {}) {
  const r = await fetchImpl(A4_REFERENCE_URL, { headers: { 'user-agent': 'mieruka-online agent-suite verifier (https://mieruka-online.vercel.app)' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`the reference could not be fetched: HTTP ${r.status}`);
  return referenceFromApi(await r.json());
}
export function verifyA4({ answer, reference, pageState }) {
  const ref = normalizeA4(reference?.paragraph);
  const ans = normalizeA4(answer);
  const refWords = ref ? ref.split(' ').length : 0;
  const base = { finalUrl: pageState?.url ?? null, reference: reference?.paragraph ?? null, referenceSource: A4_REFERENCE_URL, referenceRevision: reference?.revision ?? null, answer: answer ?? null, normalizedReferenceWords: refWords };
  if (refWords < 20) return { verdict: 'FAIL', verifierError: true, reason: `verifier error: the reference paragraph is too short to compare (${refWords} words)`, evidence: { ...base, checks: [] } };
  if (!ans) return { verdict: 'FAIL', reason: 'the agent gave no answer (its finish summary is empty)', evidence: { ...base, checks: [{ kind: 'paragraph', expected: reference.paragraph, observed: null, found: false }] } };
  const found = ans.includes(ref);
  // where the answer first departs from the reference, for the expected-vs-observed record
  const rw = ref.split(' '), aw = ans.split(' ');
  const start = aw.indexOf(rw[0]);
  let matched = 0;
  if (start >= 0) while (matched < rw.length && aw[start + matched] === rw[matched]) matched++;
  const reason = found ? 'the answer contains the article\u2019s opening paragraph, word for word (normalised)'
    : `the answer does not contain the opening paragraph: ${matched} of ${rw.length} reference words matched in order${matched < rw.length ? `, first difference at reference word ${matched + 1} ("${rw[matched]}")` : ''}`;
  return { verdict: found ? 'PASS' : 'FAIL', reason, evidence: { ...base, checks: [{ kind: 'paragraph', expected: reference.paragraph, observed: answer, found, matchedWords: matched, referenceWords: rw.length }] } };
}

/** The suite verdict for a finished run. */
export async function verifySuiteTask({ task, pageState, answer, fetchImpl }) {
  if (task === 'A1') return pageState ? verifyA1(pageState) : { verdict: 'FAIL', reason: 'the final page state could not be read from the browser', evidence: { finalUrl: null, checks: [] } };
  if (task === 'A4') {
    let reference;
    try { reference = await fetchA4Reference({ fetchImpl }); }
    catch (e) { return { verdict: 'FAIL', verifierError: true, reason: `verifier error: ${e.message}`, evidence: { finalUrl: pageState?.url ?? null, checks: [] } }; }
    return verifyA4({ answer, reference, pageState });
  }
  throw new Error(`unknown suite task ${task}`);
}
