/**
 * render.js — the public pages, as pure functions of the data model (data.js).
 *
 * No script, no form, no link to any run or registration endpoint: the pages are static HTML.
 * Wording is that of a measuring instrument: it records and reports; it does not win or lose.
 * No figure is written in this file. Every number printed comes from the model.
 */
import { stackLabel, stackOutcome, CORE_STACKS, STACK_LABELS } from './data.js';

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fmt = n => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '—');
const usd = n => (typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(6)}` : '—');
const when = iso => (iso ? esc(String(iso).replace('T', ' ').replace(/\.\d+Z$/, 'Z')) : '—');

const SCENARIO_LABELS = {
  s1: 'JS-heavy find-a-fact + form submit',
  s2: 'Multi-page research with citations',
  s3: 'Session Stitch: kill + resume',
  s4: 'Plain-text extraction',
};
const scenarioName = id => `${esc(String(id ?? '').toUpperCase())}: ${esc(SCENARIO_LABELS[id] ?? id)}`;

const EXPANSION_BLURB = {
  axtree: 'The accessibility tree is the only page representation the agent receives, and the only way it finds an element. No page script, no DOM selector queries: the DOM domain is used only for box geometry and focus on an already-found node.',
};

export const PUBLIC_CSS = `
/* Public build additions. The theme itself is style.css. */
.verdict { font-family: var(--mono); font-size: 0.78rem; white-space: nowrap; }
.verdict.pass { color: var(--accent); font-weight: 700; }
.verdict.fail { color: var(--loss); font-weight: 700; }
.verdict.reported, .verdict.none { color: var(--muted); font-weight: 400; }
.cell-sub { display: block; font-family: var(--font); font-size: 0.75rem; color: var(--muted); }
.cell-sub .pass { color: var(--accent); font-weight: 700; }
.cell-sub .fail { color: var(--loss); font-weight: 700; }
pre.json { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 1rem; overflow-x: auto; font-family: var(--mono); font-size: 0.8rem; line-height: 1.5; }
.disclosure { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--loss); border-radius: 6px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
.disclosure h3 { font-size: 1rem; margin-bottom: 0.4rem; }
.disclosure .sources { margin-top: 0.5rem; font-size: 0.78rem; color: var(--muted); }
.feature { border-left: 3px solid var(--accent); }
.provenance { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--border); font-size: 0.78rem; color: var(--muted); }
.provenance code { font-size: 0.75rem; }
.legend { font-size: 0.8rem; color: var(--muted); margin: 0.5rem 0 1.5rem; padding-left: 1.2rem; }
.table-wrap { overflow-x: auto; }
.receipt-table code { white-space: nowrap; }
.run-cards { display: grid; gap: 0.75rem; margin: 0.5rem 0 1rem; }
.run-card { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 0.75rem 1rem; }
.run-card .run-head { margin: 0 0 0.4rem; }
.run-card .result-row { font-size: 0.9rem; margin: 0.1rem 0; }
.run-card .run-share { margin-top: 0.5rem; }
.compare-strip { border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; padding: 0.6rem 1rem; margin: 0 0 1.5rem; }
.compare-strip ol { margin: 0.3rem 0 0 1.2rem; }
`;

const NAV = [['/', 'Home', 'home'], ['/dashboard', 'Dashboard', 'dashboard'], ['/receipts', 'Receipts', 'receipts'], ['/hosted', 'Hosted runs', 'hosted'], ['/run', 'Run a task', 'run']];

/** The footer link every page carries. */
export const PRIVACY_LINK = '<p class="footer-links"><a href="/privacy">Privacy policy</a></p>';

function provenance(data) {
  if (data.plain) return `<footer class="provenance">${PRIVACY_LINK}</footer>`;
  if (!data.sources?.length) return `<footer class="provenance"><p>Hosted run record, read from the run store. Hosted runs are a separate dataset from the committed results.</p>${PRIVACY_LINK}</footer>`;
  const files = data.sources.map(s => `<code>${esc(s.file)}</code> <code>${esc(s.sha256.slice(0, 12))}</code>`).join(' &middot; ');
  return `<footer class="provenance">
    <p>This page shows committed results, which are read-only. Hosted runs are started only from <a href="/run">Run a task</a>; nothing else on the site accepts input.</p>
    <p>Data (file, first 12 characters of SHA-256): ${files}</p>
    ${PRIVACY_LINK}
  </footer>`;
}

/** /privacy — the policy text, word for word as given by the site owner. */
export const PRIVACY_POLICY = [
  ['h1', 'Privacy Policy'],
  ['p', 'No accounts. You do not sign up or log in to run a task.'],
  ['p', 'Your API key is never saved. You enter your own Anthropic, OpenAI, or Google API key to pay for your run. It is held in memory only, used for that one run, and discarded when the run ends. It is never written to disk, a database, or a log, and it never appears on a receipt.'],
  ['p', 'Receipts are public. Every run produces a public receipt showing the task address and goal you submitted, the stack used, the token counts, and the verdict. Do not put anything private in a task.'],
  ['p', 'Rate limits. To enforce the daily run cap, your IP address is kept only as a salted hash. Your raw IP address is not stored.'],
  ['p', 'No tracking. This site uses no cookies and no trackers. Your browser keeps your run form entries and your receipt links on your own machine so you don\'t lose them. Your API key is never stored there.'],
  ['p', 'Questions: will@glazyr.com'],
];

export function renderPrivacy() {
  const body = PRIVACY_POLICY.map(([tag, text]) => tag === 'p' && text.startsWith('Questions: ')
    ? `<p>Questions: <a href="mailto:will@glazyr.com">will@glazyr.com</a></p>`
    : `<${tag}>${esc(text)}</${tag}>`).join('\n    ');
  return layout('Privacy Policy', `\n    ${body}\n  `, 'privacy', { sources: [], plain: true });
}

export function layout(title, body, active, data) {
  const nav = NAV.map(([href, label, id]) => `<a href="${href}"${id === active ? ' class="active"' : ''}>${label}</a>`).join('\n    ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(title)} — Mieruka</title>
  <meta name="description" content="Mieruka measures browser-agent stacks in tokens per correctly completed task. Read-only results.">
  <link rel="stylesheet" href="/style.css">
  <link rel="stylesheet" href="/public.css">
</head>
<body>
  <div class="kanji-strip" aria-hidden="true">見える化</div>
  <header>
    <a class="brand" href="/" aria-label="Mieruka (見える化, making visible)">
      <span class="kanji-hero" lang="ja">見える<span class="kanji-mark">化</span></span>
      <span class="wordmark">MIERUKA</span>
    </a>
    <nav>
    ${nav}
    </nav>
  </header>
  <main>${body}
  ${provenance(data)}
  </main>
</body>
</html>
`;
}

// ── shared pieces ────────────────────────────────────────────────────────────

function resultChip(o) {
  if (!o) return '<span class="muted">—</span>';
  if (o.invalid) return '<span class="fail">INVALID</span>';
  return o.success ? '<span class="pass">PASS</span>' : '<span class="fail">FAIL</span>';
}

function stackCell(run, stackId) {
  const o = stackOutcome(run, stackId);
  if (!o) return '<td class="num"><span class="muted">—</span></td>';
  const tokens = o.invalid ? 'not scored' : fmt(o.tokensTotal);
  return `<td class="num">${tokens}<span class="cell-sub">${resultChip(o)} &middot; ${fmt(o.latencyMs)} ms</span></td>`;
}

function lowestCell(run) {
  const w = run.receipt?.winner;
  if (!run.receipt) return '<td class="muted">—</td>';
  return `<td>${w && w !== 'none' ? esc(stackLabel(w)) : '<span class="muted">none completed</span>'}</td>`;
}

/** The core results table: one row per committed run, every scenario laid out the same way. */
function resultsTable(data, { receiptLinks = false } = {}) {
  const head = CORE_STACKS.map(id => `<th class="num">${esc(stackLabel(id))}${id === 'glazyr' ? ' <span class="badge">featured</span>' : ''}</th>`).join('');
  const rows = data.coreRuns.map(run => `
      <tr>
        <td>${scenarioName(run.scenarioId)}${receiptLinks && run.receipt ? `<span class="cell-sub"><a href="/receipts/${esc(run.id)}">receipt</a></span>` : ''}</td>
        ${CORE_STACKS.map(id => stackCell(run, id)).join('\n        ')}
        ${lowestCell(run)}
      </tr>`).join('');
  const totalCells = CORE_STACKS.map(id => {
    const t = data.totals.find(x => x.stack === id);
    return `<td class="num"><strong>${t ? fmt(t.tokens) : '—'}</strong>${t ? `<span class="cell-sub">${fmt(t.passed)} of ${fmt(t.runs)} runs completed the task</span>` : ''}</td>`;
  }).join('\n        ');
  return `<div class="table-wrap"><table class="receipt-table">
      <thead><tr><th>Scenario</th>${head}<th>Lowest tokens per correct task</th></tr></thead>
      <tbody>${rows}
      <tr class="totals-row"><td><strong>Total tokens, all committed runs</strong></td>
        ${totalCells}
        <td></td></tr>
      </tbody>
    </table></div>
    <p class="note">Each cell: tokens served, then whether the task was completed and the latency. The task, model and site are the same for every stack in a row.</p>`;
}

// ── Home ─────────────────────────────────────────────────────────────────────

export function renderHome(data) {
  const glazyr = data.totals.find(t => t.stack === 'glazyr');
  const featured = glazyr ? `
    <section class="card feature">
      <div class="card-label">Featured built-in stack</div>
      <h2>${esc(stackLabel('glazyr'))}</h2>
      <p>${esc(stackLabel('glazyr'))} is the featured built-in stack${data.glazyrVersion ? `, run as version ${esc(data.glazyrVersion)} and consumed as it ships` : ''}. Across the committed runs it served ${fmt(glazyr.tokens)} tokens and completed the task in ${fmt(glazyr.passed)} of ${fmt(glazyr.runs)} runs.</p>
    </section>` : '';
  const totalsRows = data.totals.map(t => `
      <tr>
        <td><strong>${esc(t.label)}</strong>${t.stack === 'glazyr' ? ' <span class="badge">featured</span>' : ''}</td>
        <td class="num">${fmt(t.tokens)}</td>
        <td class="num">${fmt(t.passed)} of ${fmt(t.runs)}</td>
      </tr>`).join('');
  return layout('Home', `
    <h1>Mieruka</h1>
    <p class="subtitle">Mieruka (見える化, “making visible”) is a testing tool for browser-agent stacks. It runs the same real browser task through each stack and records tokens, task success and latency. The score is tokens per correctly completed task.</p>
    <p>Mieruka is a measuring instrument. It reports what each stack served on each task; it does not take a side. The task, model and site are held constant across stacks, and every result is shown with its success and latency beside the token count.</p>
    <h2>Headline totals</h2>
    <div class="table-wrap"><table class="receipt-table">
      <thead><tr><th>Stack</th><th class="num">Tokens, all committed runs</th><th class="num">Runs completing the task</th></tr></thead>
      <tbody>${totalsRows}</tbody>
    </table></div>
    <h2>Results by scenario</h2>
    ${resultsTable(data, { receiptLinks: true })}
    ${featured}
    <h2>How the tokens are counted</h2>
    <p class="note">Glazyr MCP: the figure the stack reports for what it served (<code>tokens_this_read</code>), plus tiktoken <code>cl100k_base</code> on the tool name and arguments. Playwright MCP and raw CDP: tiktoken <code>cl100k_base</code> on each request and on the full response text or DOM. Method per stack is disclosed in the repository.</p>
    <p><a class="btn-primary" href="/dashboard">Dashboard</a> <a class="btn-secondary" href="/receipts">All receipts</a></p>
  `, 'home', data);
}

// ── Dashboard ────────────────────────────────────────────────────────────────

const verdictClass = v => (v === 'PASS' ? 'pass' : v === 'FAIL' ? 'fail' : v === 'REPORTED' ? 'reported' : 'none');

function resumeSection(data) {
  const r = data.resume;
  if (!r) return '<h2>Trace resume proof</h2><p class="muted">No resume summary is committed.</p>';
  const runs = r.runs ?? [];
  const scored = runs.filter(x => x.scored);
  const invalid = runs.filter(x => x.invalid);
  const latestScored = scored.at(-1);
  const rows = runs.map(x => {
    const byN = n => x.criteria.find(c => c.n === n);
    const cells = [1, 2, 3, 4, 5, 6].map(n => {
      const c = byN(n);
      return c ? `<td><span class="verdict ${verdictClass(c.verdict)}" title="${esc(c.criterion)}">${esc(c.verdict)}</span></td>` : '<td><span class="verdict none">—</span></td>';
    }).join('');
    const status = x.invalid ? `<span class="fail">INVALID</span><span class="cell-sub">${esc(x.invalidReason ?? '')}</span>` : x.scored ? 'scored' : '<span class="muted">not scored</span>';
    return `<tr><td><code>${esc(x.runId)}</code></td><td>${esc(x.case ?? '—')}</td><td>${status}</td>${cells}</tr>`;
  }).join('');
  const disclosures = (r.disclosures ?? []).map(d => `
    <div class="disclosure">
      <h3>${esc(d.title)}</h3>
      <p>${esc(d.text)}</p>
      <p class="sources">Sources: ${(d.sources ?? []).map(s => `${esc(s.kind)} <code>${esc(s.ref)}</code>`).join(', ')}</p>
    </div>`).join('');
  const legend = latestScored ? `<ol class="legend">${latestScored.criteria.map(c => `<li>${esc(c.criterion)}</li>`).join('')}</ol>` : '';
  return `
    <h2>Trace resume proof</h2>
    <p>resume-01 checks whether an agent that takes over after another agent is killed mid-task (case a: the browser stays up; case b: the trace bridge and the browser in use are killed too) can continue from Glazyr's trace file alone. Agent A is killed, agent B resumes from the trace, agent C does the whole task as a control. Six criteria are scored per run.</p>
    <p>${fmt(runs.length)} validation passes are recorded; ${fmt(scored.length)} were scored and ${fmt(invalid.length)} are marked invalid in their own records. Every recorded pass is listed.</p>
    <div class="table-wrap"><table class="receipt-table">
      <thead><tr><th>Run</th><th>Case</th><th>Status</th><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th><th>6</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${legend}
    <h3>Disclosures</h3>
    ${disclosures || '<p class="muted">None recorded.</p>'}`;
}

function expansionSection(data) {
  const stackBlocks = data.expansionStacks.map(s => `
    <div class="card">
      <div class="card-label">Expansion baseline</div>
      <h3>${esc(STACK_LABELS[s.id] ?? s.name)}</h3>
      <p>${esc(EXPANSION_BLURB[s.id] ?? 'A baseline measured on its own, outside the headline totals.')}</p>
    </div>`).join('');
  const runRows = data.expansionRuns.map(r => {
    const o = r.receipt ? stackOutcome(r, r.stackId) : null;
    const link = r.receipt ? `<a href="/receipts/${esc(r.id)}">receipt</a>` : '<span class="muted">no receipt</span>';
    const format = r.receipt?.stacks?.find(s => s.stack === r.stackId)?.perceptionFormat;
    return `<tr><td>${esc(stackLabel(r.stackId))}</td><td>${scenarioName(r.scenarioId)}</td><td>${format ? `<code>${esc(format)}</code>` : '<span class="muted">not stamped (before v3)</span>'}</td><td class="num">${o ? (o.invalid ? 'not scored' : fmt(o.tokensTotal)) : '—'}</td><td>${resultChip(o)}</td><td class="num">${o ? fmt(o.latencyMs) : '—'} ms</td><td>${link}</td></tr>`;
  }).join('');
  return `
    <h2>Expansion baselines</h2>
    <p>Expansion baselines are measured separately. Their runs are stored in their own file and are not part of the headline totals.</p>
    ${stackBlocks || '<p class="muted">No expansion baseline is registered.</p>'}
    ${data.expansionRuns.length
      ? `<div class="table-wrap"><table class="receipt-table"><thead><tr><th>Stack</th><th>Scenario</th><th>Perception format</th><th class="num">Tokens</th><th>Result</th><th class="num">Latency</th><th>Receipt</th></tr></thead><tbody>${runRows}</tbody></table></div>
      <p class="note">Every recorded run is listed, including runs made under earlier definitions of the format. The perception format is the version of the snapshot definition the run used; the adapter's header comment in the repository defines each version.</p>`
      : '<p class="muted">No expansion runs are committed yet.</p>'}`;
}

export function renderDashboard(data) {
  return layout('Dashboard', `
    <h1>Dashboard</h1>
    <p class="subtitle">The committed core results, the Trace resume proof with its disclosures, and the expansion baselines.</p>
    <h2>Core results</h2>
    ${resultsTable(data, { receiptLinks: true })}
    ${resumeSection(data)}
    ${expansionSection(data)}
  `, 'dashboard', data);
}

// ── Receipts index and receipt pages ─────────────────────────────────────────

const KIND_LABEL = { core: 'core run', registry: 'registry run', expansion: 'expansion baseline' };

export function renderReceiptsIndex(data) {
  const rows = data.receipts.map(r => {
    const stacks = (r.receipt.stacks ?? []).map(s => `${esc(stackLabel(s.stack))} ${s.status === 'INVALID' ? '(INVALID)' : s.success ? '(PASS)' : '(FAIL)'}`).join(', ');
    return `<tr>
      <td><a href="/receipts/${esc(r.id)}"><code>${esc(r.id)}</code></a></td>
      <td>${esc(KIND_LABEL[r.kind] ?? r.kind)}</td>
      <td>${scenarioName(r.scenarioId)}</td>
      <td>${stacks}</td>
      <td>${esc(r.model)}</td>
      <td>${when(r.startedAt)}</td>
    </tr>`;
  }).join('');
  const missing = data.runsWithoutReceipt.length
    ? `<p class="note">${fmt(data.runsWithoutReceipt.length)} recorded run(s) ended without producing a receipt and have no page here.</p>` : '';
  return layout('Receipts', `
    <h1>Receipts</h1>
    <p class="subtitle">${fmt(data.receipts.length)} stored receipts. Each has its own permanent address: <code>/receipts/&lt;id&gt;</code>.</p>
    <div class="table-wrap"><table class="receipt-table">
      <thead><tr><th>Receipt</th><th>Kind</th><th>Scenario</th><th>Stacks</th><th>Model</th><th>Started</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${missing}
  `, 'receipts', data);
}

function traceTable(result) {
  const actions = result.actions ?? [];
  if (!actions.length) return '';
  const body = actions.map(a => `<tr><td class="num">${fmt(a.seq)}</td><td class="tool-name">${esc(a.tool)}${a.isError ? ' <span class="fail">error</span>' : ''}</td><td class="num">${fmt(a.tokensIn)}</td><td class="num">${fmt(a.tokensOut)}</td><td class="num">${fmt((a.tokensIn ?? 0) + (a.tokensOut ?? 0))}</td><td class="num">${fmt(a.durationMs)} ms</td></tr>`).join('');
  return `<h3>Trace: ${esc(stackLabel(result.stack))}</h3>
    <div class="table-wrap"><table class="trace-table"><thead><tr><th>#</th><th>Tool</th><th>Tokens in</th><th>Tokens out</th><th>Total</th><th>Duration</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

export function renderReceipt(data, r) {
  const rc = r.receipt;
  const rows = (rc.stacks ?? []).map(s => {
    const invalid = s.status === 'INVALID';
    const perTask = s.tokensPerCorrectTask === null || s.tokensPerCorrectTask === undefined ? '∞' : fmt(s.tokensPerCorrectTask);
    const result = invalid ? '<span class="fail">INVALID</span>' : s.success ? '<span class="pass">PASS</span>' : '<span class="fail">FAIL</span>';
    const note = invalid ? `<tr><td colspan="6"><span class="cell-sub">Not scored: ${esc(s.invalidReason ?? 'invalid run')}</span></td></tr>`
      : s.savingsSummary ? `<tr><td colspan="6"><span class="cell-sub">${esc(s.savingsSummary)} (relative to the lowest tokens per correct task)</span></td></tr>` : '';
    return `<tr>
      <td><strong>${esc(stackLabel(s.stack))}</strong></td>
      <td class="num">${invalid ? '—' : fmt(s.tokensTotal)}</td>
      <td class="num">${invalid ? '∞' : perTask}</td>
      <td class="num">${invalid ? '—' : usd(s.estimatedCostUSD)}</td>
      <td class="num">${fmt(s.latencyMs)} ms</td>
      <td>${result}</td>
    </tr>${note}`;
  }).join('');
  const lowest = (rc.stacks?.length ?? 0) > 1
    ? `<span><strong>Lowest tokens per correct task:</strong> ${rc.winner && rc.winner !== 'none' ? esc(stackLabel(rc.winner)) : 'none completed'}</span>` : '';
  const traces = (r.results ?? []).map(traceTable).join('');
  const failure = r.error ? `<p class="note">Run record: ${esc(r.error)}</p>` : '';
  return layout(`Receipt ${r.id.slice(0, 8)}`, `
    <p class="muted"><a href="/receipts">&larr; All receipts</a></p>
    <h1>Receipt</h1>
    <div class="meta-row">
      <span><strong>Receipt:</strong> <code>${esc(r.id)}</code></span>
      <span><strong>Kind:</strong> ${esc(KIND_LABEL[r.kind] ?? r.kind)}</span>
      <span><strong>Scenario:</strong> ${scenarioName(rc.scenarioId ?? r.scenarioId)}</span>
      <span><strong>Model:</strong> ${esc(rc.model ?? r.model)}</span>
      <span><strong>Generated:</strong> ${when(rc.generatedAt)}</span>
      ${lowest}
    </div>
    <div class="table-wrap"><table class="receipt-table">
      <thead><tr><th>Stack</th><th class="num">Tokens</th><th class="num">Tokens per correct task</th><th class="num">Est. cost</th><th class="num">Latency</th><th>Result</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${failure}
    ${traces}
    <h2>Full receipt</h2>
    <p class="note">The stored receipt, unchanged. A stack that did not complete the task has no finite tokens per correct task, which JSON stores as <code>null</code>.</p>
    <pre class="json">${esc(JSON.stringify(rc, null, 2))}</pre>
  `, 'receipts', data);
}

export function renderNotFound(data) {
  return layout('Not found', `
    <h1>Not found</h1>
    <p>There is nothing at this address. <a href="/">Home</a> &middot; <a href="/dashboard">Dashboard</a> &middot; <a href="/receipts">Receipts</a></p>
  `, '', data);
}
