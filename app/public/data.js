/**
 * data.js — the public build's only data source: committed state files, read-only.
 *
 *   app/state/runs.json              the core benchmark runs (required)
 *   app/state/receipts.json          stored receipts of registry runs (optional)
 *   app/state/expansion-runs.json    expansion baseline runs (optional: "when present")
 *   app/state/stacks.json            stack definitions (optional)
 *   app/state/resume-01-summary.json Trace resume proof summary (optional)
 *   package.json                     the pinned Glazyr version (optional)
 *
 * This module only reads. Every number the public pages show is computed here from those files;
 * the page templates (render.js) contain no figures.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/** Display names. A stack id with no entry here is shown by its id. */
/** Browser Use is not offered on /run until its runner image passes acceptance (infra/api/intake.mjs BROWSER_USE_LISTED). */
export const BROWSER_USE_LISTED = true;
export const STACK_LABELS = { glazyr: 'Glazyr MCP', playwright: 'Playwright MCP', cdp: 'raw CDP', axtree: 'AX Tree', 'browser-use': 'Browser Use', stagehand: 'Stagehand' };
/** Stacks not yet offered on /run (their runner image has not passed acceptance; infra/api/intake.mjs UNLISTED_STACKS). */
export const UNLISTED_STACKS = [];   // Stagehand passed acceptance 2026-12-08 (receipt 1cd9f460)
export const CORE_STACKS = ['glazyr', 'playwright', 'cdp'];
export const SCENARIO_ORDER = ['s1', 's2', 's3', 's4'];
export const stackLabel = id => STACK_LABELS[id] ?? id;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function readJson(file, { required = false } = {}) {
  if (!fs.existsSync(file)) {
    if (required) throw new Error(`public build needs ${file}, which does not exist`);
    return null;
  }
  const bytes = fs.readFileSync(file);
  try {
    return { value: JSON.parse(bytes.toString('utf8')), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

const sum = xs => xs.reduce((a, b) => a + b, 0);
const scenarioRank = id => { const i = SCENARIO_ORDER.indexOf(id); return i === -1 ? SCENARIO_ORDER.length : i; };

/** One entry of a receipt's stacks[], or the raw result if there is no receipt. */
export function stackOutcome(run, stackId) {
  const s = run.receipt?.stacks?.find(x => x.stack === stackId);
  const r = run.results?.find(x => x.stack === stackId);
  if (!s && !r) return null;
  const invalid = s?.status === 'INVALID';
  return {
    stack: stackId,
    tokensTotal: s?.tokensTotal ?? r?.tokensTotal ?? null,
    latencyMs: s?.latencyMs ?? r?.latencyMs ?? null,
    success: invalid ? false : (s?.success ?? r?.success ?? false),
    invalid,
    invalidReason: invalid ? (s.invalidReason ?? null) : null,
  };
}

/**
 * @param {{ stateDir: string, packageFile?: string }} p
 */
export function loadPublicData({ stateDir, packageFile }) {
  const sources = [];
  const load = (name, opts) => {
    const r = readJson(path.join(stateDir, name), opts);
    if (r) sources.push({ file: `app/state/${name}`, sha256: r.sha256 });
    return r?.value ?? null;
  };

  const runsDoc = load('runs.json', { required: true });
  const coreRuns = (runsDoc.runs ?? []).map(r => ({
    id: String(r.runId), kind: 'core', scenarioId: r.scenarioId, model: r.model, startedAt: r.startedAt ?? '',
    receipt: r.receipt ?? null, results: r.results ?? [],
  }));

  const toRecords = (doc, kind) => (doc?.runs ?? []).map(r => ({
    id: String(r.receiptId), kind, scenarioId: r.scenarioId, model: r.model, startedAt: r.startedAt ?? '',
    stackId: r.stackId, status: r.status, error: r.error ?? null,
    receipt: r.receipt ?? null, results: r.result ? [r.result] : [],
  }));
  const registryRuns = toRecords(load('receipts.json'), 'registry');
  const expansionRuns = toRecords(load('expansion-runs.json'), 'expansion');

  const stacksDoc = load('stacks.json');
  const stacks = stacksDoc?.stacks ?? [];
  const resume = load('resume-01-summary.json');

  let glazyrVersion = null;
  if (packageFile && fs.existsSync(packageFile)) {
    try { glazyrVersion = JSON.parse(fs.readFileSync(packageFile, 'utf8')).dependencies?.['@glazyr/mcp'] ?? null; } catch { /* leave null */ }
  }

  // Every stored receipt, each at one stable id.
  const all = [...coreRuns, ...registryRuns, ...expansionRuns];
  const receipts = all.filter(r => r.receipt);
  const seen = new Set();
  for (const r of receipts) {
    if (!ID_RE.test(r.id)) throw new Error(`receipt id ${JSON.stringify(r.id)} is not safe to use in a URL`);
    if (seen.has(r.id)) throw new Error(`receipt id ${r.id} appears twice; receipt URLs must be unique`);
    seen.add(r.id);
  }
  receipts.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
  const runsWithoutReceipt = all.filter(r => !r.receipt);

  // Totals: tokens summed over the committed core runs, per stack.
  const stackIds = [...CORE_STACKS, ...new Set(coreRuns.flatMap(r => r.results.map(x => x.stack)).filter(s => !CORE_STACKS.includes(s)))];
  const totals = stackIds.map(id => {
    const outcomes = coreRuns.map(r => stackOutcome(r, id)).filter(Boolean);
    return {
      stack: id,
      label: stackLabel(id),
      runs: outcomes.length,
      passed: outcomes.filter(o => o.success).length,
      tokens: sum(outcomes.map(o => o.tokensTotal ?? 0)),
    };
  }).filter(t => t.runs > 0);

  const coreRowsSorted = coreRuns.slice().sort((a, b) => scenarioRank(a.scenarioId) - scenarioRank(b.scenarioId) || a.startedAt.localeCompare(b.startedAt));

  return {
    sources,
    coreRuns: coreRowsSorted,
    totals,
    receipts,
    runsWithoutReceipt,
    expansionRuns: expansionRuns.slice().sort((a, b) => scenarioRank(a.scenarioId) - scenarioRank(b.scenarioId) || a.startedAt.localeCompare(b.startedAt)),
    expansionStacks: stacks.filter(s => s.expansion === true),
    resume,
    glazyrVersion,
  };
}
