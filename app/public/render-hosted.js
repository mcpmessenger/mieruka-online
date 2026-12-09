/**
 * render-hosted.js — pages for hosted runs (records in the AWS run store), rendered on request by the
 * site's hosted function. Same layout and wording rules as the committed pages: a measuring instrument,
 * every number from the record.
 */
import { layout, esc, fmt } from './render.js';
import { stackLabel, BROWSER_USE_LISTED, UNLISTED_STACKS } from './data.js';

const HOSTED_NOTE = 'Hosted runs load first-party resources only; cross-host subresources are blocked by egress policy.';
export const SCRIPTED_NOTE = 'Scripted scenarios make no model calls: each stack is driven by the harness\'s fixed script. The model named in a run record is the harness configuration default, not a model that ran.';
export const CAP_NOTE = 'The token cap is checked after each tool call, so a run can finish up to one read past it.';
const STATUS = { done: 'completed', stopped: 'stopped by a cap', 'limit-stopped': 'not run: per-visitor daily run cap', invalid: 'refused before launch', failed: 'failed', running: 'running', queued: 'queued' };

function versionsTable(v) {
  if (!v) return '';
  const rows = [
    ['Glazyr MCP', v.glazyr && `${v.glazyr.package}@${v.glazyr.version} (browser bundle ${v.glazyr.browserBundle})`],
    ['Playwright MCP', v.playwrightMcp && `${v.playwrightMcp.package}@${String(v.playwrightMcp.version).replace(/^Version\s+/, '')} (Playwright ${v.playwrightMcp.playwright}, ${v.playwrightMcp.browser})`],
    ['raw CDP', v.rawCdp && `${v.rawCdp.driver}${v.rawCdp.version ? ` ${v.rawCdp.version}` : ''}, ${v.rawCdp.browser}${v.rawCdp.lockSha256 ? `; installed set (package-lock.json) sha256 ${String(v.rawCdp.lockSha256).slice(0, 12)}` : ''}`],
    ['AX Tree', v.axtree && `${v.axtree.perceptionFormat}, ${v.axtree.browser}`],
    ['Stagehand', v.stagehand && `${v.stagehand.package}@${v.stagehand.version} (${v.stagehand.browser}; installed set (package-lock.json) sha256 ${String(v.stagehand.lockSha256 ?? '').slice(0, 12)})`],
    ['Browser Use', v.browserUse && `${v.browserUse.package}==${v.browserUse.version} (Python ${v.browserUse.python}, ${v.browserUse.browser}; installed set sha256 ${String(v.browserUse.freezeSha256 ?? '').slice(0, 12)})`],
    ['Node / OS', `${v.node ?? ''} / Ubuntu ${v.ubuntu ?? ''}`],
  ].filter(r => r[1]);
  return `<h2>Versions on the runner box</h2><div class="table-wrap"><table class="receipt-table"><tbody>${rows.map(([k, val]) => `<tr><td>${esc(k)}</td><td><code>${esc(val)}</code></td></tr>`).join('')}</tbody></table></div>`;
}

function callsTable(result) {
  const actions = result?.actions ?? [];
  if (!actions.length) return '<p class="muted">No calls were made.</p>';
  return `<div class="table-wrap"><table class="trace-table"><thead><tr><th>#</th><th>Call</th><th class="num">Tokens in</th><th class="num">Tokens out</th><th class="num">Total</th><th class="num">Duration</th></tr></thead><tbody>${
    actions.map(a => `<tr><td class="num">${fmt(a.seq)}</td><td class="tool-name">${esc(a.tool)}${a.isError ? ' <span class="fail">error</span>' : ''}</td><td class="num">${fmt(a.tokensIn)}</td><td class="num">${fmt(a.tokensOut)}</td><td class="num">${fmt((a.tokensIn ?? 0) + (a.tokensOut ?? 0))}</td><td class="num">${fmt(a.durationMs)} ms</td></tr>`).join('')
  }</tbody><tfoot><tr class="totals-row"><td colspan="2"><strong>Served tokens</strong></td><td class="num">${fmt(result.tokensIn)}</td><td class="num">${fmt(result.tokensOut)}</td><td class="num"><strong>${fmt(result.tokensTotal)}</strong></td><td></td></tr></tfoot></table></div>`;
}

/** The verification method, named. Receipts from before page-state/v2 carry no methodId: they are v1. */
export function verifierMethod(v) {
  if (v.methodId) return `<p class="note"><strong>Method:</strong> <code>${esc(v.methodId)}</code> — ${esc(v.method ?? '')}</p>`;
  return `<p class="note"><strong>Method:</strong> <code>v1: the stack's own read</code> — ${esc(v.method ?? '')}. This verdict is not comparable with verdicts by method page-state/v2, which read the final page from the browser itself.</p>`;
}

/** Shown on every Browser Use receipt and wherever its served figure is compared (harness/hosted/browser-use.js SERVED_DISCLOSURE). */
export const BROWSER_USE_DISCLOSURE = 'Browser Use\u2019s model writes code and reads what the code prints \u2014 its served tokens are printed output, not a page representation.';
export const isBrowserUse = rec => (rec?.receipt?.stacks?.[0]?.stack ?? rec?.stack) === 'browser-use';
/** Shown on every Stagehand receipt and wherever its served figure is compared (harness/hosted/stagehand.js ACT_NOTE). */
export const STAGEHAND_ACT_NOTE = 'Stagehand\u2019s act() makes its own model call over its own page snapshot for each click, type and submit; those prompts are counted as served tokens and their usage as model tokens.';
export const isStagehand = rec => (rec?.receipt?.stacks?.[0]?.stack ?? rec?.stack) === 'stagehand';
function stagehandNote(rec) {
  const f = rec.stagehand ?? {};
  const calls = f.actModelUsage ? ` act() model calls: ${fmt(f.actModelCalls)} (${fmt(f.actModelUsage.input)} in / ${fmt(f.actModelUsage.output)} out, included in the model tokens).` : '';
  const shots = f.images?.count ? ` Images in act() prompts: ${fmt(f.images.count)} (${fmt(f.images.bytes)} bytes), recorded as a count and size, not as tokens.` : '';
  return `<p class="note stagehand-note"><strong>${esc(STAGEHAND_ACT_NOTE)}</strong>${esc(calls)}${esc(shots)}</p>`;
}

function browserUseNote(rec) {
  const f = rec.browserUse ?? {};
  const shots = f.screenshots ? ` Screenshots the agent took: ${fmt(f.screenshots.count)} (${fmt(f.screenshots.bytes)} bytes), recorded as a count and size, not as tokens.` : '';
  const own = f.agentReportedSuccess === true || f.agentReportedSuccess === false ? ` Browser Use\u2019s own finish verdict (recorded, not used): ${f.agentReportedSuccess ? 'success' : 'not successful'}.` : '';
  return `<p class="note browser-use-disclosure"><strong>${esc(BROWSER_USE_DISCLOSURE)}</strong>${esc(shots)}${esc(own)}</p>`;
}

/**
 * Provider errors (amendment 2026-12-06): a run that ended on a provider error has no verdict. It is not a FAIL, it
 * is left out of pass/fail tallies, and tokens per correct task stay null; served tokens are shown as measured.
 * Derived from the record itself: the classification a new run records, or, for any receipt, its recorded agent
 * error (the same rule as harness/hosted/providers.js PROVIDER_ERROR_RE). Records are never rewritten.
 */
export const PROVIDER_ERROR_RE = /^(?:model API (?:error (?:429|500|502|503|504)\b|unreachable\b|timeout after a partial response\b)|Model(?:RateLimit|Provider)Error: status_code: (?:429|500|502|503|504)\b)/;   // the second form: Browser Use's own model client
export const NO_VERDICT_LABEL = 'No verdict \u2014 provider error';
export function isProviderError(rec) {
  if (rec?.classification === 'no-verdict-provider-error') return true;
  return !rec?.stoppedBy && rec?.status !== 'invalid' && !isLimitStopped(rec) && PROVIDER_ERROR_RE.test(String(rec?.agent?.error ?? ''));
}
/**
 * Key rejected (ruling 2026-12-08): the model API refused the run's key (Google answers 400 "API key not valid"; 401
 * and 403 likewise). The agent never acted, so the run has no verdict: not a FAIL, left out of tallies. Derived from
 * the recorded agent error, like a provider error; records are never rewritten.
 */
export const KEY_REJECTED_RE = /^model API error (?:400: API key not valid\b|401\b|403\b)/;
export const KEY_REJECTED_LABEL = 'No verdict \u2014 key rejected';
export function isKeyRejected(rec) {
  return !rec?.stoppedBy && rec?.status !== 'invalid' && !isLimitStopped(rec) && KEY_REJECTED_RE.test(String(rec?.agent?.error ?? ''));
}
/**
 * The key tier, only as the record shows it: a recorded 429 that names a free-tier quota proves free tier; an operator
 * key label ('paid', 'free-1', 'free-2') is shown as a label, never as the tier. Nothing else is claimed.
 */
export const FREE_TIER_QUOTA_RE = /FreeTier|generate_content_free_tier_requests/;
export function keyTierText(rec) {
  if (FREE_TIER_QUOTA_RE.test(JSON.stringify(rec?.agent ?? {}))) return 'free-tier quota (named by a recorded 429)';
  if (rec?.keyLabel) return `operator label "${rec.keyLabel}" (not evidence of the tier)`;
  return null;
}
/**
 * Cannot attempt (ruling 2026-12-09): a cap stop with zero model calls. The agent never acted, so it is not a FAIL;
 * the reason is drawn from the record (which cap). Display-only, derived from the record; records are never rewritten.
 */
export function modelCallsOf(rec) {
  return (rec?.agent?.turns ?? 0) + (rec?.stagehand?.actModelCalls ?? 0) + (rec?.browserUse?.modelCalls?.length ?? 0);
}
export function cannotAttemptReason(rec) {
  // zero model calls must be shown by the record itself (a recorded call count), not inferred from a missing field
  if (!rec?.stoppedBy || isLimitStopped(rec) || !Number.isInteger(rec?.agent?.turns) || modelCallsOf(rec) > 0) return null;
  const cap = String(rec.stoppedBy);
  if (/^token cap\b/.test(cap)) return 'the page read exceeds the token cap before the first model call';
  if (/^wall-clock cap\b/.test(cap)) return 'the wall-clock cap was reached before the first model call';
  return `the ${cap} was reached before the first model call`;
}
/** A run with no verdict, and why: { label, kind, errorName, explain }, or null for a scored run. */
export function noVerdictOf(rec) {
  const ca = cannotAttemptReason(rec);
  if (ca) return { label: `Cannot attempt \u2014 ${ca}.`, kind: 'cap stop before the first model call', errorName: 'Run error', statusText: `stopped by the ${rec.stoppedBy} before the first model call (cannot attempt)`,
    explain: `Stopped by the ${rec.stoppedBy} with zero model calls: the agent never acted, so this is not a FAIL. It is left out of pass/fail tallies, and its tokens per correct task stay unset. Served tokens are shown as measured.` };
  if (isProviderError(rec)) return { label: NO_VERDICT_LABEL, kind: 'provider error', errorName: 'Provider error',
    explain: 'The model provider failed the run, so it has no verdict: it is not a FAIL, it is left out of pass/fail tallies, and its tokens per correct task stay unset. Served tokens are shown as measured.' };
  if (isKeyRejected(rec)) return { label: KEY_REJECTED_LABEL, kind: 'rejected model key', errorName: 'Key rejected',
    explain: 'The model API rejected the run\u2019s key before the agent could act, so it has no verdict: it is not a FAIL, it is left out of pass/fail tallies, and its tokens per correct task stay unset. Served tokens (the harness\u2019s opening navigate and read) are shown as measured.' };
  return null;
}
export function providerErrorSummary(rec) {
  const nv = noVerdictOf(rec) ?? { label: NO_VERDICT_LABEL, explain: '' };
  return `<div class="provider-error-summary" role="note" style="border:1px solid var(--border);border-radius:6px;padding:.5rem .8rem;margin:.5rem 0 1rem">
    <p style="margin:.2rem 0"><strong>${esc(nv.label)}:</strong> ${esc(clipText(rec.agent?.error ?? '', 400))}</p>
    <p class="cell-sub">${esc(nv.explain)}</p>
    ${providerFailureTable(rec)}
  </div>`;
}
/** A retry's error class: recorded since amendment v2 (2026-12-08); before it, only 429/503 were retried and the status names the class. */
const retryClass = x => x.errorClass ?? (x.status != null ? String(x.status) : 'unknown');
const callName = x => (x.actCall ? `act() call ${fmt(x.actCall)}` : `model call ${fmt(x.call)}`);
/** "N (503 ×2, timeout-no-response ×1)", or "none". */
export function retriesUsed(rec) {
  const rs = rec.agent?.retries ?? [];
  if (!rs.length) return 'none';
  const by = {};
  for (const x of rs) by[retryClass(x)] = (by[retryClass(x)] ?? 0) + 1;
  return `${fmt(rs.length)} (${Object.entries(by).map(([c, n]) => `${c} \u00d7${fmt(n)}`).join(', ')})`;
}
/** Amendment v2 forensics of the call that ended a run on a provider error (new records only). */
function providerFailureTable(rec) {
  const f = rec.agent?.providerFailure;
  if (!f) return '';
  const row = (k, v) => `<tr><td><strong>${k}</strong></td><td>${v}</td></tr>`;
  const tries = (f.retries ?? []).map(x => `retry ${fmt(x.retry)} after ${fmt(Math.round((x.delayMs ?? 0) / 1000))} s (${esc(retryClass(x))}): ${esc(x.outcome ?? 'not recorded')}`).join('<br>') || 'none';
  return `<div class="table-wrap"><table class="receipt-table provider-failure"><tbody>
    ${row('Ending error class', `<code>${esc(f.errorClass ?? 'unknown')}</code>`)}
    ${row('Ending call', esc(f.actCall ? `act() call ${fmt(f.actCall)}` : `model call ${fmt(f.call)}`))}
    ${row('That call\u2019s payload', `${fmt(f.payloadTokens)} tokens (${fmt(f.payloadChars)} characters) sent to the model`)}
    ${row('Elapsed before the failure', `${fmt(f.elapsedMs)} ms`)}
    ${row('Attempts on that call', `${fmt(f.attempts)}`)}
    ${row('Retries and outcomes', tries)}
  </tbody></table></div>`;
}
function retriesTable(rec) {
  const rs = rec.agent?.retries ?? [];
  if (!rs.length) return rec.agent?.retryPolicy ? '<p class="note">Provider retries: none.</p>' : '';
  const classes = rec.agent?.retryPolicy?.classes ?? (rec.agent?.retryPolicy?.statuses ?? [429, 503]).map(String);
  return `<p class="note">Provider retries used: ${esc(retriesUsed(rec))}. Retried classes: ${classes.map(c => `<code>${esc(c)}</code>`).join(', ')} only; same model, inside the run's caps.</p><div class="table-wrap"><table class="receipt-table retries"><thead><tr><th>Call</th><th class="num">Retry</th><th>Class</th><th>Error</th><th class="num">Delay</th><th>At</th><th>Outcome</th></tr></thead><tbody>${
    rs.map(x => `<tr><td>${callName(x)}</td><td class="num">${fmt(x.retry)}</td><td><code>${esc(retryClass(x))}</code></td><td>${esc(x.error)}</td><td class="num">${fmt(Math.round((x.delayMs ?? 0) / 1000))} s</td><td>${esc(x.at ?? '')}</td><td>${esc(x.outcome ?? 'not recorded')}</td></tr>`).join('')}</tbody></table></div>`;
}

/** Did this run fail (not completed, or completed without a PASS)? A provider-error run did not fail: it has no verdict. */
export function runFailed(rec) {
  if (noVerdictOf(rec)) return false;
  if (rec.status !== 'done') return true;
  if (rec.verifier) return rec.verifier.verdict !== 'PASS';
  return !(rec.results ?? []).length || (rec.results ?? []).some(r => !r.success);
}

/** An agent-suite check (A1 field, A4 paragraph) as one list item: expected vs observed. */
function suiteCheckItem(c, ev) {
  const ok = c.found ? '<span class="pass">found</span>' : '<span class="fail">not found</span>';
  if (c.kind === 'field') return `<li>field <code>${esc(c.field)}</code>: expected <code>${esc(JSON.stringify(c.expected))}</code>, observed <code>${esc(JSON.stringify(c.observed))}</code>: ${ok}</li>`;
  return `<li>opening paragraph${ev.referenceRevision ? ` (reference: Wikipedia revision ${esc(ev.referenceRevision)}, fetched by the verifier)` : ''}: ${ok}${c.referenceWords ? ` (${fmt(c.matchedWords)} of ${fmt(c.referenceWords)} reference words matched in order)` : ''}
    <span class="cell-sub">Expected: ${esc(clipText(c.expected, 600))}</span><span class="cell-sub">Observed (the agent's answer): ${esc(clipText(c.observed ?? 'none', 600))}</span></li>`;
}
/** Expected vs observed rows of an agent-suite run's failure summary. */
function suiteRows(rec, row, code) {
  const ev = rec.verifier?.evidence ?? {};
  const checks = (ev.checks ?? []).filter(c => c.kind === 'field' || c.kind === 'paragraph');
  const urlCheck = (ev.checks ?? []).find(c => c.kind === 'url');
  return [
    urlCheck ? row('Expected URL', code(urlCheck.expected)) : '',
    ...checks.map(c => c.kind === 'field'
      ? row(`Field ${esc(c.field)}`, `expected ${code(JSON.stringify(c.expected))}, observed ${code(JSON.stringify(c.observed))}`)
      : row('Expected paragraph', esc(clipText(c.expected, 300))) + row('Observed answer', esc(clipText(c.observed ?? 'none', 300)))),
  ].join('');
}
/** The last stack call that returned without an error (the counter's actions on the result). */
export function lastCompletedCall(rec) {
  const acts = (rec.results?.[0]?.actions ?? []).filter(a => !a.isError);
  const a = acts[acts.length - 1];
  return a ? `#${a.seq} ${a.tool}` : 'none';
}
/** The agent's own last action (not the harness's opening navigate/read), or how it stopped. */
export function agentFinalAction(rec) {
  const st = (rec.agent?.steps ?? []).filter(s => s.by !== 'harness');
  const s = st[st.length - 1];
  if (!s) return rec.agent?.claim ? `finish: ${clipText(rec.agent.claim, 160)}` : 'none (the agent made no move)';
  const args = s.args && Object.keys(s.args).length ? ` ${JSON.stringify(s.args)}` : '';
  return `${s.tool}${args}${s.isError ? ' (error)' : ''}${rec.agent?.claim ? `, then finish: ${clipText(rec.agent.claim, 160)}` : ''}`;
}
const clipText = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

/**
 * The first screen of a failed receipt: what was expected, what was observed, and the one-line reason,
 * before the full detail. Every value comes from the record.
 */
/**
 * A run the per-visitor daily cap refused. Not a stack failure: it is never scored, compared, totalled
 * or put in an edition. Older records (status "stopped", the cap named in stoppedBy) count too.
 */
export function isLimitStopped(rec) {
  return rec?.status === 'limit-stopped' || rec?.limitStopped === true || /^per-visitor daily run cap\b/.test(String(rec?.stoppedBy ?? ''));
}
export const limitSentence = rec => rec.reason && /^Stopped by the per-visitor daily run cap/.test(rec.reason) ? rec.reason : `Stopped by the ${rec.stoppedBy ?? 'per-visitor daily run cap'} before the goal was reached.`;

/** The first screen of a limit-stopped receipt: the plain sentence, nothing about the stack. */
export function limitSummary(rec) {
  return `<div class="limit-summary" role="note" style="border:1px solid var(--border);border-radius:6px;padding:.5rem .8rem;margin:.5rem 0 1rem">
    <p style="margin:.2rem 0"><strong>Not run:</strong> ${esc(limitSentence(rec))}</p>
    <p class="cell-sub">This is a limit, not a stack result: the run is not scored and appears in no comparison, total or edition.</p>
  </div>`;
}

export function failureSummary(rec) {
  if (isLimitStopped(rec)) return limitSummary(rec);
  if (noVerdictOf(rec)) return providerErrorSummary(rec);
  if (!runFailed(rec)) return '';
  const v = rec.verifier, ev = v?.evidence ?? {};
  const exp = rec.task?.expected ?? {};
  const textCheck = (ev.checks ?? []).find(c => c.kind === 'text');
  const observedText = textCheck?.found && textCheck.excerpt ? `…${clipText(textCheck.excerpt, 240)}…`
    : ev.pageExcerpt ? clipText(ev.pageExcerpt, 240)
    : v && !v.methodId ? 'not recorded (receipt from before method page-state/v2)'
    : 'no page text was read';
  const observedUrl = ev.finalUrl ?? (rec.status === 'invalid' ? 'none (refused before launch)' : 'none');
  const scripted = !rec.task ? (rec.results ?? []).map(r => r._verifyReason ?? r._error).filter(Boolean)[0] : null;
  const reason = clipText([
    rec.status === 'invalid' ? (rec.error ?? rec.refusal ?? rec.receipt?.stacks?.[0]?.invalidReason ?? 'refused before launch') : null,
    rec.stoppedBy ? `stopped by the ${rec.stoppedBy} before the goal was reached` : null,
    rec.agent?.error ? `run error: ${rec.agent.error}` : rec.status === 'failed' && rec.error ? `run error: ${rec.error}` : null,
    v?.reason ?? scripted ?? null,
  ].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join('; ') || 'the run did not complete', 400);
  const row = (k, val) => `<tr><td><strong>${k}</strong></td><td>${val}</td></tr>`;
  const code = s => s ? `<code>${esc(s)}</code>` : '<span class="muted">none given</span>';
  return `<div class="failure-summary" role="note" style="border:1px solid #b3261e;border-radius:6px;padding:.5rem .8rem;margin:.5rem 0 1rem">
    <p style="margin:.2rem 0 .4rem"><span class="fail"><strong>Why this run failed:</strong></span> ${esc(reason)}</p>
    <div class="table-wrap"><table class="receipt-table"><tbody>
      ${rec.suite ? suiteRows(rec, row, code) : rec.task ? `${row('Expected text', code(exp.text))}${row('Expected URL', code(exp.url))}` : row('Expected', 'the scenario\'s scripted checks')}
      ${row('Observed text', esc(observedText))}
      ${row('Observed URL', ev.finalUrl ? `<code>${esc(observedUrl)}</code>` : esc(observedUrl))}
      ${rec.task ? row('Last completed call', esc(lastCompletedCall(rec))) : ''}
      ${rec.task ? row('Agent\u2019s final action', esc(agentFinalAction(rec))) : ''}
      ${rec.agent?.retryPolicy ? row('Provider retries used', esc(retriesUsed(rec))) : ''}
    </tbody></table></div>
  </div>`;
}

export function renderHostedReceipt(rec, id) {
  const r = rec.receipt;
  const s = r?.stacks?.[0];
  const result = rec.results?.[0];
  const v = rec.verifier;
  const nv = noVerdictOf(rec), pe = !!nv;
  const statusLine = pe ? esc(nv.statusText ?? `ended on a ${nv.kind} (no verdict)`) : `${esc(STATUS[rec.status] ?? rec.status)}${rec.stoppedBy ? ` (${esc(rec.stoppedBy)})` : ''}`;
  const verdict = pe ? `<span class="muted">${esc(nv.label)}</span>` : isLimitStopped(rec) ? '<span class="muted">LIMIT-STOPPED (not scored)</span>' : rec.status === 'invalid' ? '<span class="fail">INVALID</span>' : v ? `<span class="${v.verdict === 'PASS' ? 'pass' : 'fail'}">${esc(v.verdict)}</span>` : '<span class="muted">none</span>';
  const evidence = v?.evidence?.checks?.length ? `<ul>${v.evidence.checks.map(c => c.kind === 'field' || c.kind === 'paragraph' ? suiteCheckItem(c, v.evidence) : `<li>${esc(c.kind === 'text' ? `text "${c.expected}"` : `URL ${c.expected}`)}: ${c.found ? '<span class="pass">found</span>' : '<span class="fail">not found</span>'}${c.kind === 'url' ? ` (final URL ${esc(c.actual ?? 'unknown')})` : ''}${c.excerpt ? `<span class="cell-sub">…${esc(c.excerpt)}…</span>` : ''}</li>`).join('')}</ul>` : '';
  const task = rec.task ? `<h2>Task</h2><div class="table-wrap"><table class="receipt-table"><tbody>
      <tr><td>Start URL</td><td><code>${esc(rec.task.url)}</code></td></tr>
      <tr><td>Goal</td><td>${esc(rec.task.goal)}</td></tr>
      <tr><td>Expected end-state</td><td>${rec.task.expected?.text ? `text: <code>${esc(rec.task.expected.text)}</code> ` : ''}${rec.task.expected?.url ? `URL: <code>${esc(rec.task.expected.url)}</code>` : ''}</td></tr>
    </tbody></table></div>` : '';
  const agent = rec.agent ? `<h2>Agent</h2><p>${esc(rec.agent.provider ?? '')} model <code>${esc(rec.agent.model ?? '')}</code> (the fixed default for the provider unless an operator launch), ${fmt(rec.agent.turns)} model calls, model tokens ${fmt(rec.agent.modelUsage?.input)} in / ${fmt(rec.agent.modelUsage?.output)} out.</p>
    ${rec.agent.claim ? `<p class="note">The agent's own claim, recorded and not used for the verdict: “${esc(String(rec.agent.claim).slice(0, 400))}”</p>` : ''}
    ${rec.agent.error ? `<p class="note">${pe ? nv.errorName : 'Run error'}: ${esc(rec.agent.error)}</p>` : ''}${retriesTable(rec)}` : '';
  const body = `
    <p class="muted"><a href="/hosted">&larr; Hosted runs</a></p>
    <h1>Hosted receipt</h1>
    ${failureSummary(rec)}
    <p class="note">${esc(rec.disclosure ?? HOSTED_NOTE)} Hosted numbers are a separate dataset from the committed results and are not compared with them.</p>
    <div class="meta-row">
      <span><strong>Receipt:</strong> <code>${esc(id)}</code></span>
      <span><strong>Kind:</strong> ${esc(rec.kind)}${rec.edition ? ` (edition ${esc(rec.edition)})` : ''}</span>
      ${rec.suite ? `<span><strong>Suite:</strong> ${esc(rec.suite.id)} task ${esc(rec.suite.task)} (${esc(rec.suite.name)}, agent version of ${esc(rec.suite.scenarioOf)}; verifier <code>${esc(rec.suite.verifier)}</code>) <a href="/agent-suite">agent-suite table</a></span>` : ''}
      ${keyTierText(rec) ? `<span><strong>Model key:</strong> ${esc(keyTierText(rec))}</span>` : ''}
      <span><strong>Stack:</strong> ${esc(stackLabel(s?.stack ?? rec.stack ?? ''))}</span>
      <span><strong>Status:</strong> ${statusLine}</span>
      ${rec.caps?.tokens ? `<span><strong>Caps:</strong> ${fmt(rec.caps.tokens)} tokens${rec.caps.wallClockMs ? `, ${fmt(Math.round(rec.caps.wallClockMs / 60000))} min` : ''}${rec.caps.maxTurns ? `, ${fmt(rec.caps.maxTurns)} model calls` : ''} <span class="cell-sub">${esc(CAP_NOTE)}</span></span>` : ''}
      <span><strong>Verdict:</strong> ${verdict}</span>
      ${rec.agent?.retryPolicy ? `<span><strong>Provider retries:</strong> ${esc(retriesUsed(rec))}</span>` : ''}
    </div>
    ${s ? `<div class="table-wrap"><table class="receipt-table"><thead><tr><th>Stack</th><th class="num">Served tokens</th><th class="num">Latency</th><th>Result</th></tr></thead><tbody><tr>
      <td><strong>${esc(stackLabel(s.stack))}</strong></td><td class="num">${s.status === 'INVALID' ? 'not scored' : fmt(s.tokensTotal)}</td><td class="num">${fmt(s.latencyMs)} ms</td>
      <td>${pe ? `<span class="muted">${esc(nv.label)}</span>` : isLimitStopped(rec) ? '<span class="muted">LIMIT-STOPPED</span>' : s.status === 'INVALID' ? '<span class="fail">INVALID</span>' : s.success ? '<span class="pass">PASS</span>' : '<span class="fail">FAIL</span>'}</td></tr>
      ${s.invalidReason ? `<tr><td colspan="4"><span class="cell-sub">Not scored: ${esc(s.invalidReason)}</span></td></tr>` : ''}</tbody></table></div>` : ''}
    ${isBrowserUse(rec) ? browserUseNote(rec) : ''}${isStagehand(rec) ? stagehandNote(rec) : ''}
    ${task}
    ${v ? `<h2>Verifier</h2><p>${verdict} — ${pe ? `the run ended on a ${esc(nv.kind)}, so this page check is recorded and not scored: ` : ''}${esc(v.reason)}</p>${verifierMethod(v)}${evidence}${v.evidence?.pageExcerpt ? `<p class="note">Final page text (start, from the browser): <span class="cell-sub">${esc(v.evidence.pageExcerpt)}</span></p>` : ''}` : ''}
    ${agent}
    <h2>Calls</h2>
    ${callsTable(result)}
    ${versionsTable(rec.versions)}
    ${rec.egress ? `<h2>Egress</h2><p class="note">${esc(rec.egress.policy)}. Allowed hosts: ${(rec.egress.allowedHosts ?? []).map(h => `<code>${esc(h)}</code>`).join(', ')}.</p>` : ''}
    ${rec.box ? `<p class="note">Runner box <code>${esc(rec.box.instanceId)}</code> (${esc(rec.box.instanceType)}, image <code>${esc(rec.box.imageId)}</code>), one run per box, destroyed after the run. ${esc(rec.startedAt ?? '')} – ${esc(rec.finishedAt ?? '')}</p>` : ''}
    <h2>Full record</h2>
    <pre class="json">${esc(JSON.stringify(rec, null, 2))}</pre>`;
  return layout(`Hosted receipt ${String(id).slice(0, 8)}`, body, 'hosted', { sources: [] });
}

/**
 * A hosted edition: one dated set of operator runs on runner boxes (app/state/hosted-editions/<id>.json).
 * A separate dataset from the committed fixture (app/state/runs.json), never merged with it or compared with it.
 */
/** An edition's runs, without any limit-stopped run (a limit is not a measurement). */
export function editionRuns(ed) {
  return (ed?.runs ?? []).filter(r => !(isLimitStopped(r) || /^per-visitor daily run cap\b/.test(String(r.note ?? ''))));
}

export function renderEditionPage(ed) {
  const rows = editionRuns(ed).map(r => `<tr><td>${esc(String(r.scenarioId).toUpperCase())}</td><td>${esc(stackLabel(r.stack))}</td><td>${esc(r.engine)}</td>
    <td class="num">${r.status === 'done' || r.tokensTotal != null ? fmt(r.tokensTotal) : '—'}</td><td class="num">${r.latencyMs != null ? `${fmt(r.latencyMs)} ms` : '—'}</td>
    <td>${r.success ? '<span class="pass">PASS</span>' : `<span class="fail">${r.status === 'done' ? 'FAIL' : esc(STATUS[r.status] ?? r.status)}</span>`}${r.note ? `<span class="cell-sub">${r.success ? '' : 'Reason: '}${esc(r.note)}</span>` : ''}</td>
    <td><a href="/receipts/${esc(r.receiptId)}"><code>${esc(String(r.receiptId).slice(0, 8))}</code></a></td></tr>`).join('');
  const body = `
    <p class="muted"><a href="/hosted">&larr; Hosted runs</a></p>
    <h1>Hosted edition ${esc(ed.date)}</h1>
    <p class="subtitle">Edition <code>${esc(ed.editionId)}</code>, run ${esc(ed.date)} on disposable runner boxes (image <code>${esc(ed.image?.imageId ?? '')}</code>, harness commit <code>${esc(String(ed.image?.gitCommit ?? '').slice(0, 7))}</code>). Operator launches, scripted scenarios, ceiling ${fmt(ed.caps?.tokens)} tokens per run. ${esc(CAP_NOTE)}</p>
    <p class="note">${esc(SCRIPTED_NOTE)}</p>
    <p class="note">${esc(ed.disclosure ?? HOSTED_NOTE)} This edition is a separate dataset from the committed results (local runs, Glazyr 0.3.3) and is not compared with them.</p>
    <div class="table-wrap"><table class="receipt-table"><thead><tr><th>Scenario</th><th>Stack</th><th>Engine</th><th class="num">Served tokens</th><th class="num">Latency</th><th>Result</th><th>Receipt</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${versionsTable(ed.versions)}
    ${ed.notes?.length ? `<h2>Notes</h2><ul>${ed.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}`;
  return layout(`Hosted edition ${ed.date}`, body, 'hosted', { sources: [] });
}


export const IN_FLIGHT = ['queued', 'running', 'verifying'];
export const IN_FLIGHT_TEXT = {
  queued: 'Queued: waiting for a runner box.',
  running: 'Running: the agent is driving the stack on a runner box.',
  verifying: 'Verifying: the agent has stopped and the verifier is reading the final page.',
};
const when = s => esc(String(s ?? '').replace('T', ' ').replace(/\.\d+Z$/, 'Z'));

/**
 * /hosted: runs still in flight (with their status) above the recorded receipts. In-flight entries come
 * from the job status records; each links to its receipt address, which shows the live status until
 * the receipt lands.
 */
export function renderHostedIndex(list, active = []) {
  const rows = list.map(x => `<tr><td><a href="/receipts/${esc(x.id)}"><code>${esc(x.id)}</code></a></td><td>${when(x.lastModified)}</td></tr>`).join('');
  const live = active.map(j => `<tr><td><a href="/receipts/${esc(j.jobId)}"><code>${esc(j.jobId)}</code></a></td><td>${esc(j.stack ? stackLabel(j.stack) : j.kind ?? '')}${j.scenarioId && j.scenarioId !== 'task' ? ` (${esc(String(j.scenarioId).toUpperCase())})` : ''}</td><td><strong>${esc(j.status)}</strong></td><td>${when(j.updatedAt ?? j.startedAt ?? j.queuedAt)}</td></tr>`).join('');
  return layout('Hosted runs', `
    <h1>Hosted runs</h1>
    <p class="subtitle">Runs made on disposable runner boxes. ${esc(HOSTED_NOTE)} This is a separate dataset from the committed results.</p>
    <p><a class="btn-primary" href="/run">Run a task</a> <a href="/agent-suite">Hosted agent suite (A1, A4)</a></p>
    <h2>In flight</h2>
    <div class="table-wrap"><table class="receipt-table" id="in-flight"><thead><tr><th>Run</th><th>Stack</th><th>Status</th><th>Since</th></tr></thead><tbody>${live || '<tr><td colspan="4" class="muted">No runs in flight.</td></tr>'}</tbody></table></div>
    <h2>Recorded</h2>
    <div class="table-wrap"><table class="receipt-table"><thead><tr><th>Receipt</th><th>Recorded</th></tr></thead><tbody>${rows || '<tr><td colspan="2" class="muted">No hosted runs yet.</td></tr>'}</tbody></table></div>
    ${active.length ? '<script>setTimeout(function () { location.reload(); }, 15000);</script><p class="note">This page refreshes every 15 seconds while runs are in flight.</p>' : ''}
  `, 'hosted', { sources: [] });
}

/**
 * /agent-suite: the hosted agent suite (agent-suite-v1), built from its receipts only. A separate dataset from the
 * committed scripted table (app/state/runs.json): agent runs are never merged into it, and books-task acceptance
 * receipts are not part of it. A task has a column only when a receipt backs at least one of its cells; S3 has no
 * agent version and is shown as "cannot attempt" with no runs.
 * @param {{ suite: string, cells: { stack: string, task: string, receiptId: string }[] }} index
 * @param {Record<string, object|null>} receipts  receipt id -> record (null: not readable)
 */
export const SUITE_TASK_NAMES = { A1: 'A1 \u2014 agent form submit (agent version of S1)', A4: 'A4 \u2014 agent extraction (agent version of S4)' };
export const SUITE_STACK_ORDER = ['glazyr', 'playwright', 'axtree', 'cdp', 'browser-use', 'stagehand'];
export const S3_CANNOT = 'Cannot attempt \u2014 agent loops cannot be killed and resumed mid-flight';
export function renderAgentSuite(index, receipts) {
  const cells = (index?.cells ?? []).filter(c => receipts[c.receiptId]);
  const tasks = ['A1', 'A4'].filter(t => cells.some(c => c.task === t));
  const cellOf = (stack, task) => cells.find(c => c.stack === stack && c.task === task) ?? null;
  const stacks = SUITE_STACK_ORDER.filter(s => cells.some(c => c.stack === s));
  const sums = Object.fromEntries(tasks.map(t => [t, { pass: 0, scored: 0, noVerdict: 0 }]));
  const cellHtml = (stack, task) => {
    const c = cellOf(stack, task);
    if (!c) return '<td class="muted">no receipt</td>';
    const rec = receipts[c.receiptId];
    const s = resultSummary(rec, c.receiptId);
    const pe = s.noVerdict;
    if (pe) sums[task].noVerdict++; else if (!s.limitStopped) { sums[task].scored++; if (s.verdict === 'PASS') sums[task].pass++; }
    const cls = s.verdict === 'PASS' ? 'pass' : pe || s.limitStopped ? 'muted' : 'fail';
    const perCorrect = s.verdict === 'PASS' && typeof s.servedTokens === 'number' ? fmt(s.servedTokens) : '\u221e';
    return `<td><span class="${cls}"><strong>${esc(s.verdict)}</strong></span>${rec.stoppedBy ? `<span class="cell-sub">${esc(rec.stoppedBy)}</span>` : ''}
      <span class="cell-sub">served ${s.servedTokens == null ? '\u2014' : fmt(s.servedTokens)} tokens; tokens per correct task ${pe ? 'unset (no verdict)' : perCorrect}</span>
      <span class="cell-sub">model ${s.modelTokens ? `${fmt(s.modelTokens.input)} in / ${fmt(s.modelTokens.output)} out` : '\u2014'}; ${s.durationMs == null ? '\u2014' : `${fmt(s.durationMs)} ms`}</span>
      <span class="cell-sub">retries: ${esc(retriesUsed(rec))}${keyTierText(rec) ? `; key: ${esc(keyTierText(rec))}` : ''}</span>
      <span class="cell-sub"><a href="/receipts/${esc(c.receiptId)}"><code>${esc(c.receiptId.slice(0, 8))}</code></a></span></td>`;
  };
  const rows = stacks.map(st => `<tr><td><strong>${esc(stackLabel(st))}</strong></td>${tasks.map(t => cellHtml(st, t)).join('')}<td class="muted">${esc(S3_CANNOT)}</td></tr>`).join('');
  const tally = tasks.map(t => `<td><strong>${fmt(sums[t].pass)} of ${fmt(sums[t].scored)}</strong> passed<span class="cell-sub">${fmt(sums[t].noVerdict)} not scored (no verdict, or cannot attempt), not counted</span></td>`).join('');
  const any = rows.length > 0;
  return layout('Agent suite', `
    <p class="muted"><a href="/hosted">&larr; Hosted runs</a></p>
    <h1>Hosted agent suite <code>${esc(index?.suite ?? '')}</code></h1>
    <p class="subtitle">A model drives every stack through the same task text, with the same model and the same caps (200,000 tokens, 10 minutes, 40 model calls). Each cell is one hosted receipt.</p>
    <p class="note"><strong>A separate dataset.</strong> These are agent runs. The committed scripted table (Home, Dashboard) is scripted, with no model in the loop; nothing here is merged into it or compared with it. Books-task acceptance receipts are not part of this suite.</p>
    ${any ? `<div class="table-wrap"><table class="receipt-table"><thead><tr><th>Stack</th>${tasks.map(t => `<th>${esc(SUITE_TASK_NAMES[t])}</th>`).join('')}<th>S3 \u2014 session stitch</th></tr></thead>
      <tbody>${rows}</tbody><tfoot><tr class="totals-row"><td><strong>Passed</strong></td>${tally}<td class="muted">no runs, by design</td></tr></tfoot></table></div>`
      : '<p class="muted">No agent-suite receipts yet.</p>'}
    <p class="note">Verdicts: PASS is proven by the end state (A1: the httpbin <code>/post</code> echo holds every specified value; A4: the agent's answer contains the article's opening paragraph, fetched independently by the verifier). FAIL means the agent acted and missed. "No verdict \u2014 provider error" runs are left out of the tallies. Task definitions and match rules: <code>harness/hosted/agent-suite.js</code>, <code>docs/agent-suite/2026-12-08-agent-suite-v1.md</code>. S3 has no agent version: an agent loop cannot be killed and resumed mid-flight, so it is not attempted.</p>
  `, 'hosted', { sources: [] });
}

export const BOX_START_NOTE = 'A new runner box takes about 3 to 5 minutes to start before it takes a run.';

/** Why a queued run is still waiting, from the dispatcher's last decision (job.dispatch, added by the intake). */
export function queueExplanation(job) {
  const d = job.dispatch;
  const T = job.queueTimeoutMinutes ?? 45;
  const limit = `A run still queued ${T} minutes after queueing is failed with the reason and does not run late.`;
  if (!d) return `Waiting for the dispatcher, which checks the queue every minute. ${limit}`;
  const as = d.at ? ` (as of ${when(d.at)})` : '';
  const n = x => fmt(x ?? 0);
  if (d.launchError) return `Launching runner boxes is failing right now${as}: ${esc(d.launchError)}. ${limit}`;
  if (d.boxes >= d.max && !(d.booting > 0)) return `All ${n(d.max)} runner boxes are busy with other runs; ${n(d.waiting)} run(s) waiting${as}. This run starts when a box finishes. ${BOX_START_NOTE} ${limit}`;
  if (d.booting > 0) return `${n(d.booting)} runner box(es) starting${d.newestBoxAt ? `, the newest launched ${when(d.newestBoxAt)}` : ''}; ${n(d.waiting)} run(s) waiting${as}, ${n(d.boxes)} of ${n(d.max)} boxes in use. ${BOX_START_NOTE} ${limit}`;
  return `A box is launched at the dispatcher's next check (every minute)${as}. ${BOX_START_NOTE} ${limit}`;
}

/**
 * A receipt address whose job exists and has not finished: its live status, refreshing until the receipt lands.
 * Queued: "Queued — waiting for a runner box" with the reason it is waiting. Running or verifying: "Run in progress".
 */
export function renderHostedPending(job, id) {
  const status = IN_FLIGHT.includes(job.status) ? job.status : 'queued';
  const queued = status === 'queued';
  const waitedMin = job.queuedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(job.queuedAt)) / 60000)) : null;
  return layout(`Run ${String(id).slice(0, 8)}: ${status}`, `
    <p class="muted"><a href="/hosted">&larr; Hosted runs</a></p>
    <h1>${queued ? 'Queued \u2014 waiting for a runner box' : 'Run in progress'}</h1>
    <p class="subtitle" id="run-status" data-status="${esc(status)}" data-dispatch-at="${esc(job.dispatch?.at ?? '')}"><strong>${esc(IN_FLIGHT_TEXT[status])}</strong></p>
    ${queued ? `<p id="queue-why">${queueExplanation(job)}</p>` : ''}
    <div class="meta-row">
      <span><strong>Run:</strong> <code>${esc(id)}</code></span>
      ${job.stack ? `<span><strong>Stack:</strong> ${esc(stackLabel(job.stack))}</span>` : ''}
      ${job.queuedAt ? `<span><strong>Queued:</strong> ${when(job.queuedAt)}${waitedMin != null && queued ? ` (${fmt(waitedMin)} min ago)` : ''}</span>` : ''}
      ${job.startedAt ? `<span><strong>Box started:</strong> ${when(job.startedAt)}</span>` : ''}
    </div>
    <p class="note">The receipt replaces this page here, at the same address, when the run finishes. This page checks every 5 seconds; there is no need to reload.</p>
    <script>
    (function () {
      var id = ${JSON.stringify(String(id))}, el = document.getElementById('run-status');
      function tick() {
        fetch('/api/jobs/' + encodeURIComponent(id), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            // any change of state (or a new dispatcher decision while queued) re-renders the page
            if (j && (j.status !== el.getAttribute('data-status') || (j.status === 'queued' && ((j.dispatch && j.dispatch.at) || '') !== el.getAttribute('data-dispatch-at')))) { location.reload(); return; }
            setTimeout(tick, 5000);
          })
          .catch(function () { setTimeout(tick, 5000); });
      }
      setTimeout(tick, 5000);
    })();
    </script>
  `, 'hosted', { sources: [] });
}

/** The reason box of a job that ended without a receipt (shown on its page and inline on /run). */
export function endedSummary(job) {
  return `<div class="failure-summary" role="note" style="border:1px solid #b3261e;border-radius:6px;padding:.5rem .8rem;margin:.5rem 0 1rem">
      <p><span class="fail"><strong>${esc(job.expired ? 'Not started:' : 'Failed:')}</strong></span> ${esc(job.error)}</p>
    </div>`;
}

/**
 * The inline result of a finished run for the /run page cards (GET /api/jobs/<id>/result). Every value
 * comes from the receipt record; a failed run carries the same "Why this run failed" block its receipt
 * page shows (failureSummary), so the two never differ.
 */
export function resultSummary(rec, id) {
  const s = rec.receipt?.stacks?.[0] ?? null;
  const limited = isLimitStopped(rec);
  const invalid = limited || rec.status === 'invalid' || s?.status === 'INVALID';
  const nv = limited ? null : noVerdictOf(rec), pe = !!nv;
  const failed = !limited && runFailed(rec);
  return {
    id, status: rec.status, final: true, limitStopped: limited, providerError: !limited && isProviderError(rec), keyRejected: !limited && !isProviderError(rec) && isKeyRejected(rec), noVerdict: pe,
    verdict: pe ? nv.label : limited ? 'LIMIT-STOPPED' : invalid ? 'INVALID' : rec.verifier?.verdict ?? (failed ? 'FAIL' : 'PASS'),
    stack: s?.stack ?? rec.stack ?? null, stackLabel: stackLabel(s?.stack ?? rec.stack ?? ''),
    servedTokens: invalid ? null : (s?.tokensTotal ?? null),
    modelTokens: rec.agent?.modelUsage ? { input: rec.agent.modelUsage.input ?? 0, output: rec.agent.modelUsage.output ?? 0 } : null,
    model: rec.agent?.model ?? null,
    durationMs: s?.latencyMs ?? null,
    expected: rec.task?.expected ?? null,
    stoppedBy: rec.stoppedBy ?? null,
    failed,
    failureHtml: failed || limited || pe ? failureSummary(rec) : '',
    receiptUrl: `/receipts/${id}`,
    servedNote: isBrowserUse(rec) ? BROWSER_USE_DISCLOSURE : isStagehand(rec) ? STAGEHAND_ACT_NOTE : null,
  };
}

/** A finished job with no receipt and a stated reason (failed by the queue timeout, or its box died). */
export function renderHostedEnded(job, id) {
  return layout(`Run ${String(id).slice(0, 8)}: ${job.status}`, `
    <p class="muted"><a href="/hosted">&larr; Hosted runs</a></p>
    <h1>Run ended without a receipt</h1>
    ${endedSummary(job)}
    <div class="meta-row">
      <span><strong>Run:</strong> <code>${esc(id)}</code></span>
      ${job.stack ? `<span><strong>Stack:</strong> ${esc(stackLabel(job.stack))}</span>` : ''}
      ${job.queuedAt ? `<span><strong>Queued:</strong> ${when(job.queuedAt)}</span>` : ''}
      ${job.finishedAt ?? job.recordedAt ? `<span><strong>Ended:</strong> ${when(job.finishedAt ?? job.recordedAt)}</span>` : ''}
    </div>
    <p class="note">This run has no receipt, so no token counts are recorded for it.</p>
  `, 'hosted', { sources: [] });
}

export function renderHostedNotFound(id) {
  return layout('Not found', `<h1>Not found</h1><p>No run or receipt <code>${esc(id)}</code> exists.</p><p><a href="/hosted">Hosted runs</a></p>`, 'hosted', { sources: [] });
}

/**
 * The /run hints for the expected end-state fields (advice only; nothing is blocked). The page runs this
 * very function (inlined with toString), so the tested logic is the shipped logic.
 *   text: the verifier searches the final page for the exact text, so a URL or a long sentence there is
 *         likely a mistake; a URL with the URL field empty gets a pointer to that field
 *   url:  a non-empty value that does not start with http:// or https://
 */
export function expectedHints(text, url) {
  var t = String(text == null ? '' : text), u = String(url == null ? '' : url).trim();
  var lower = t.toLowerCase();
  var hasUrl = lower.indexOf('http://') !== -1 || lower.indexOf('https://') !== -1;
  var words = t.split(/\s+/).filter(function (w) { return w.length > 0; }).length;
  var out = { text: '', url: '' };
  if (hasUrl || words >= 8) {
    out.text = 'The verifier searches the final page for this exact text. A short phrase exactly as it appears on the page works best \u2014 for example a title or heading.';
    if (hasUrl && !u) out.text += ' This text contains a URL \u2014 URLs belong in the Expected URL field below.';
  }
  var ul = u.toLowerCase();
  if (u && ul.indexOf('http://') !== 0 && ul.indexOf('https://') !== 0) out.url = 'This does not look like a URL. The verifier compares it against the final page\u2019s address.';
  return out;
}

export const RUN_STORE_KEY = 'mieruka-run-v1';
/** The per-visitor daily run cap as the run page states it (the intake's DEFAULT_DAILY_CAP; a test keeps them equal). */
export const RUNS_PER_DAY = 50;

export function renderRunPage() {
  return layout('Run a task', `
    <h1>Run a task</h1>
    <p class="subtitle">Give a start page, a goal and the end-state the finished page must show. An agent drives each chosen stack toward the goal with your model key; an independent check of the final page decides the verdict. Each stack is one run on its own disposable box, with its own receipt.</p>
    <p class="note">${esc(HOSTED_NOTE)} Your key is encrypted for the run, used only in the runner's memory, and never stored, logged or shown. This page remembers your form and your receipt links in this browser only; it never stores the key. Caps per run: 200,000 tokens, 10 minutes. ${esc(CAP_NOTE)} ${fmt(RUNS_PER_DAY)} runs per visitor per day (each stack is one run).</p>
    <form id="task" class="stack-form" autocomplete="off">
      <div class="field"><label for="url">Start URL</label><input id="url" type="text" required placeholder="Example: https://httpbin.org/forms/post" aria-describedby="url-hint"><span id="url-hint" class="cell-sub">The grey address is an example, not a value. Type your own start page.</span></div>
      <div class="field"><label for="goal">Goal</label><textarea id="goal" rows="2" required></textarea></div>
      <p class="note" id="expected-hint">Expected end-state: give the text the finished page shows, the URL it ends on, or both. If you give both text and URL, both must match.</p>
      <div class="field"><label for="etext">Expected end-state: text the finished page shows</label><input id="etext" type="text" aria-describedby="expected-hint etext-hint"><span id="etext-hint" class="cell-sub" aria-live="polite"></span></div>
      <div class="field"><label for="eurl">and/or the URL it ends on</label><input id="eurl" type="text" aria-describedby="expected-hint eurl-hint"><span id="eurl-hint" class="cell-sub" aria-live="polite"></span></div>
      <div class="field"><label>Stacks</label>
        <label><input type="checkbox" name="stack" value="glazyr" checked> Glazyr MCP</label>
        <label><input type="checkbox" name="stack" value="playwright" checked> Playwright MCP</label>
        <label><input type="checkbox" name="stack" value="axtree"> AX Tree</label>
        <label><input type="checkbox" name="stack" value="cdp"> raw CDP</label>
        ${UNLISTED_STACKS.includes('stagehand') ? '' : '<label><input type="checkbox" name="stack" value="stagehand"> Stagehand</label>'}
        ${BROWSER_USE_LISTED ? '<label><input type="checkbox" name="stack" value="browser-use"> Browser Use</label>' : ''}</div>
      <div class="field"><label for="provider">Model provider</label><select id="provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option><option value="google">Google (Gemini)</option></select></div>
      <div class="field"><label for="model">Model</label><select id="model" aria-describedby="model-note"><option value="">Provider default</option></select><span id="model-note" class="cell-sub">The list comes from the server: only models the runner can run are offered. Leave it on the default to run the provider's default model.</span></div>
      <div class="field"><label for="key">API key</label><input id="key" type="password" required autocomplete="off" aria-describedby="key-note"><span id="key-note" class="cell-sub">Your Anthropic, OpenAI, or Google API key, for the provider chosen above. Used in memory for this run only — never saved. See the <a href="/privacy">privacy policy</a>.</span></div>
      <div class="form-actions"><button type="submit" class="btn-primary">Queue the runs</button><span id="status" class="muted" role="status"></span></div>
      <p id="runs-left" class="cell-sub" aria-live="polite"></p>
    </form>
    <div id="queued" aria-live="polite"></div>
    <script>
    (function () {
      var STORE = ${JSON.stringify(RUN_STORE_KEY)}, FIELDS = ['url', 'goal', 'etext', 'eurl', 'provider', 'model'];
      var LIVE = ${JSON.stringify(IN_FLIGHT)};
      var f = document.getElementById('task'), st = document.getElementById('status'), out = document.getElementById('queued');
      var $ = function (id) { return document.getElementById(id); };
      var boxes = function () { return Array.prototype.slice.call(document.querySelectorAll('input[name=stack]')); };
      var labelOf = function (v) { var b = boxes().filter(function (x) { return x.value === v; })[0]; return b ? b.parentNode.textContent.trim() : v; };
      var state = { form: null, submissions: [] };
      // the stored state: form fields, chosen stacks and this visitor's own receipt links. Never the key.
      function load() { try { var s = JSON.parse(localStorage.getItem(STORE) || 'null'); if (s && typeof s === 'object') state = { form: s.form || null, submissions: Array.isArray(s.submissions) ? s.submissions : [] }; } catch (e) {} }
      function save() { try { localStorage.setItem(STORE, JSON.stringify({ form: state.form, submissions: state.submissions.slice(0, 10) })); } catch (e) {} }
      function readForm() { var o = {}; FIELDS.forEach(function (k) { o[k] = $(k).value; }); o.stacks = boxes().filter(function (b) { return b.checked; }).map(function (b) { return b.value; }); return o; }
      function writeForm(o) { if (!o) return; FIELDS.forEach(function (k) { if (typeof o[k] === 'string') $(k).value = o[k]; }); if (Array.isArray(o.stacks)) boxes().forEach(function (b) { b.checked = o.stacks.indexOf(b.value) !== -1; }); }
      var LIVE_TEXT = ${JSON.stringify(IN_FLIGHT_TEXT)};
      var num = function (n) { return n == null ? '\\u2014' : Number(n).toLocaleString('en-US'); };
      var el = function (tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
      var row = function (dl, k, v) { var r = el('div', 'result-row'); r.appendChild(el('strong', null, k + ': ')); r.appendChild(document.createTextNode(v)); dl.appendChild(r); };
      // one card per run: live status while in flight; the finished result inline once it has landed
      function card(run) {
        var c = el('div', 'run-card'); c.setAttribute('data-id', run.id);
        var head = el('p', 'run-head'); head.appendChild(el('strong', null, labelOf(run.stack)));
        var res = run.result;
        if (res && res.final) {
          head.appendChild(document.createTextNode(' '));
          head.appendChild(el('span', res.verdict === 'PASS' ? 'verdict pass' : res.limitStopped || res.noVerdict || res.providerError ? 'verdict none' : 'verdict fail', res.verdict));
          c.appendChild(head);
          var dl = el('div', 'result-body');
          if (res.missing) row(dl, 'Result', 'no receipt is available for this run');
          else {
            row(dl, 'Served tokens', num(res.servedTokens));
            if (res.servedNote) dl.appendChild(el('p', 'cell-sub served-note', res.servedNote));
            row(dl, 'Model tokens', res.modelTokens ? num(res.modelTokens.input) + ' in / ' + num(res.modelTokens.output) + ' out' + (res.model ? ' (' + res.model + ')' : '') : '\\u2014');
            row(dl, 'Duration', res.durationMs == null ? '\\u2014' : (res.durationMs / 1000).toFixed(1) + ' s');
            var e = res.expected || {};
            row(dl, 'Expected end state', [e.text ? 'text "' + e.text + '"' : '', e.url ? 'URL ' + e.url : ''].filter(Boolean).join(' and ') || '\\u2014');
            if (res.stoppedBy) row(dl, 'Stopped by', res.stoppedBy);
          }
          c.appendChild(dl);
          // the same "Why this run failed" block the receipt page shows, rendered by the site from the receipt
          if ((res.failed || res.limitStopped) && res.failureHtml) { var w = el('div', res.limitStopped ? 'run-limit' : 'run-failure'); w.innerHTML = res.failureHtml; c.appendChild(w); }
        } else {
          var s = el('span', 'run-status muted', run.status ? ' \\u2014 ' + (LIVE_TEXT[run.status] || run.status) : ''); s.setAttribute('data-id', run.id);
          head.appendChild(s); c.appendChild(head);
        }
        var share = el('p', 'cell-sub run-share');
        share.appendChild(document.createTextNode(res && res.final ? 'Shareable copy: ' : 'Shareable copy (the same result, at its own address): '));
        var a = el('a', null, 'receipt ' + run.id.slice(0, 8)); a.href = run.receiptUrl; a.target = '_blank'; a.rel = 'noopener'; share.appendChild(a);
        c.appendChild(share);
        return c;
      }
      // two or more stacks on one submission: served tokens side by side, lowest first, ratio vs the highest
      function strip(sub) {
        // limit-stopped and provider-error runs have no verdict: they never enter the comparison
        var runs = sub.runs.filter(function (r) { return !(r.result && (r.result.limitStopped || r.result.noVerdict || r.result.providerError)); });
        var done = runs.filter(function (r) { return r.result && r.result.final && typeof r.result.servedTokens === 'number'; });
        if (runs.length < 2 || done.length < 2 || done.length !== runs.length) return null;
        done = done.slice().sort(function (x, y) { return x.result.servedTokens - y.result.servedTokens; });
        var hi = done[done.length - 1].result.servedTokens;
        var box = el('div', 'compare-strip'); box.appendChild(el('p', null, 'Served tokens, same task (lowest first):'));
        var ol = el('ol');
        done.forEach(function (r) {
          var t = r.result.servedTokens, li = el('li');
          li.appendChild(el('strong', null, labelOf(r.stack) + ' '));
          li.appendChild(document.createTextNode(num(t) + ' tokens'));
          li.appendChild(el('span', r.result.verdict === 'PASS' ? 'verdict pass' : (r.result.noVerdict || r.result.providerError) ? 'verdict none' : 'verdict fail', ' ' + r.result.verdict));
          li.appendChild(el('span', 'cell-sub', t === hi ? 'the highest served-token count here' : (t > 0 ? (hi / t).toFixed(1) + '\\u00d7 fewer served tokens than ' + labelOf(done[done.length - 1].stack) : 'no served tokens')));
          ol.appendChild(li);
        });
        box.appendChild(ol);
        var notes = done.filter(function (r) { return r.result.servedNote; }).map(function (r) { return r.result.servedNote; });
        if (notes.length) box.appendChild(el('p', 'cell-sub served-note', notes[0]));
        return box;
      }
      function render() {
        out.textContent = '';
        state.submissions.forEach(function (sub) {
          var p = el('p', 'queue-confirm'); p.appendChild(el('strong', null, 'You selected: '));
          var n = sub.runs.length;
          p.appendChild(document.createTextNode(sub.selected.map(labelOf).join(', ') + ' \\u2014 ' + (sub.outcome === 'queued' ? n + (n === 1 ? ' run' : ' runs') + ' queued' : sub.message)));
          if (sub.at) { p.appendChild(document.createTextNode(' ')); p.appendChild(el('span', 'cell-sub', sub.at.replace('T', ' ').slice(0, 19) + 'Z')); }
          out.appendChild(p);
          var list = el('div', 'run-cards');
          sub.runs.forEach(function (run) { list.appendChild(card(run)); });
          if (n) out.appendChild(list);
          var cmp = strip(sub); if (cmp) out.appendChild(cmp);
        });
      }
      // live runs poll the status endpoint; a run that has ended fetches its result once; polling stops
      // when every card is final
      var timer = null;
      function poll() {
        timer = null;
        var open = [];
        state.submissions.forEach(function (sub) { sub.runs.forEach(function (run) { if (!(run.result && run.result.final)) open.push(run); }); });
        if (!open.length) return;
        var waits = open.map(function (run) {
          var ended = run.status && LIVE.indexOf(run.status) === -1;
          var url = ended ? '/api/jobs/' + encodeURIComponent(run.id) + '/result' : '/api/jobs/' + encodeURIComponent(run.id);
          return fetch(url, { cache: 'no-store' }).then(function (r) { return r.status === 404 ? { missing: true } : r.ok ? r.json() : null; }).then(function (j) {
            if (!j) return;
            if (ended) { run.result = j.missing ? { final: true, missing: true, verdict: 'FAIL' } : (j.final ? j : null); if (!j.final && j.status) run.status = j.status; return; }
            if (j.missing) { run.status = 'ended'; return; }
            if (j.status && j.status !== run.status) run.status = j.status;
          }).catch(function () {});
        });
        Promise.all(waits).then(function () { save(); render(); if (!timer) timer = setTimeout(poll, 5000); });
      }
      function start() { if (timer) clearTimeout(timer); timer = null; poll(); }
      // runs left today: the same counter the daily cap enforces, read through the site
      function showQuota(q) { if (q && typeof q.remaining === 'number') $('runs-left').textContent = q.remaining + ' of ' + q.limit + ' runs left today'; }
      function loadQuota() { fetch('/api/quota', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { if (j) showQuota(j.quota); }).catch(function () {}); }
      function restore() { load(); writeForm(state.form); render(); start(); loadQuota(); }
      restore();
      window.addEventListener('pageshow', function (e) { if (e.persisted) restore(); });
      // the model list comes from the server (GET /api/models): the page never names a model itself
      var modelList = null;
      function fillModels(wanted) {
        var sel = $('model'), prov = $('provider').value;
        var entry = modelList && modelList.providers ? modelList.providers.filter(function (x) { return x.id === prov; })[0] : null;
        sel.textContent = '';
        var def = entry ? entry.models.filter(function (m) { return m.id === entry.defaultModel; })[0] : null;
        var o = document.createElement('option'); o.value = ''; o.textContent = def ? 'Default \\u2014 ' + def.label : 'Provider default'; sel.appendChild(o);
        (entry ? entry.models : []).forEach(function (m) { if (m.id === entry.defaultModel) return; var x = document.createElement('option'); x.value = m.id; x.textContent = m.label; sel.appendChild(x); });
        var ok = entry && entry.models.some(function (m) { return m.id === wanted && m.id !== entry.defaultModel; });
        sel.value = ok ? wanted : '';
      }
      function loadModels() {
        fetch('/api/models', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
          if (!j || !j.providers) return;
          modelList = j; fillModels(state.form && state.form.model);
        }).catch(function () {});
      }
      fillModels(state.form && state.form.model);
      loadModels();
      $('provider').addEventListener('change', function () { fillModels(''); state.form = readForm(); save(); });
      // expected end-state hints: advice only, never a reason to block the submission
      var expectedHints = ${expectedHints.toString()};
      function showHints() { var h = expectedHints($('etext').value, $('eurl').value); $('etext-hint').textContent = h.text; $('eurl-hint').textContent = h.url; }
      showHints();
      f.addEventListener('input', function (e) { if (e.target && (e.target.id === 'etext' || e.target.id === 'eurl')) showHints(); if (e.target && e.target.id === 'key') return; state.form = readForm(); save(); });
      f.addEventListener('change', function (e) { if (e.target && (e.target.id === 'etext' || e.target.id === 'eurl')) showHints(); if (e.target && e.target.id === 'key') return; state.form = readForm(); save(); });
      f.addEventListener('submit', function (e) {
        e.preventDefault();
        var form = readForm(), v = function (k) { return form[k].trim(); };
        var body = { url: v('url'), goal: v('goal'), expected: {}, stacks: form.stacks, provider: v('provider'), apiKey: $('key').value };
        if (v('model')) body.model = v('model');                       // no model chosen: the provider default, exactly as before
        if (v('etext')) body.expected.text = v('etext');
        if (v('eurl')) body.expected.url = v('eurl');
        state.form = form; save();
        st.textContent = 'Sending\\u2026';
        fetch('/api/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
          .then(function (r) { return r.json().then(function (j) { return [r.status, j]; }); })
          .then(function (x) {
            $('key').value = ''; body.apiKey = '';
            var s = x[0], j = x[1], items = j.queued || j.receipts || [];
            if (!items.length) { st.textContent = j.error || ('HTTP ' + s); return; }
            var sub = { at: new Date().toISOString(), selected: form.stacks.slice(), outcome: s === 202 ? 'queued' : 'not queued',
              message: s === 202 ? '' : (s === 422 ? 'refused before launch: ' : s === 429 ? '' : 'not started: ') + (j.error || ('HTTP ' + s)),
              runs: items.map(function (q, i) { return { stack: q.stack || form.stacks[i] || '', id: q.jobId || q.id, receiptUrl: q.receiptUrl, status: s === 202 ? 'queued' : '' }; }) };
            state.submissions.unshift(sub); save(); render(); start();
            if (j.quota) showQuota(j.quota); else loadQuota();
            st.textContent = s === 202 ? 'Queued. Each receipt link shows the run\\u2019s live status until the receipt lands.' : (j.error || ('HTTP ' + s));
          })
          .catch(function (err) { st.textContent = 'Error: ' + err.message; });
      });
    })();
    </script>
  `, 'run', { sources: [] });
}
