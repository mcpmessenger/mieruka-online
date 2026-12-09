/**
 * discover.js — the agent-discoverability files at the site root: /robots.txt, /sitemap.xml, /llms.txt
 * (directive 2026-12-09). Generated at build time; nothing here reads or changes a table, a receipt or a run.
 *
 * Accuracy fences: the only figures are the committed per-stack totals (computed from the same data the home page
 * renders) and the agent-suite-v1 scoreboard exactly as published at /agent-suite. Neutral wording: Mieruka measures,
 * it does not rank. A no-verdict cell is never called a failure; "cannot attempt" keeps its reason.
 */
export const SITE_URL = 'https://mieruka-online.vercel.app';
export const REPO_URL = 'https://github.com/mcpmessenger/mieruka-online';

export function renderRobots() {
  return ['User-agent: *', 'Allow: /', '', `Sitemap: ${SITE_URL}/sitemap.xml`, ''].join('\n');
}

const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
/** paths: site-relative paths ('/', '/dashboard', …). Absolute URLs, each once, in the order given. */
export function renderSitemap(paths) {
  const urls = [...new Set(paths)].map(p => `  <url><loc>${xmlEsc(SITE_URL + (p === '/' ? '/' : p))}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...urls, '</urlset>', ''].join('\n');
}

/** The agent-suite-v1 scoreboard, exactly as published at /agent-suite (final under the 2026-12-09 rulings). */
export const AGENT_SUITE_SCOREBOARD = [
  '- A1: PASS \u2014 Playwright MCP, AX Tree, Browser Use. FAIL \u2014 Glazyr MCP and raw CDP (the radio button and checkbox were not set). No verdict \u2014 provider error \u2014 Stagehand.',
  '- A4: PASS \u2014 Glazyr MCP, Playwright MCP, AX Tree, Stagehand. Cannot attempt \u2014 raw CDP (the page read exceeds the token cap before the first model call). No verdict \u2014 provider error \u2014 Browser Use.',
  '- Totals: 7 PASS, 2 FAIL, 1 cannot attempt, 2 no verdict.',
];
export const SUITE_STACK_LABELS = ['Glazyr MCP', 'Playwright MCP', 'AX Tree', 'raw CDP', 'Browser Use', 'Stagehand'];

const fmt = n => Number(n).toLocaleString('en-US');

/** @param {{ totals: { stack: string, label: string, tokens: number }[] }} data  the site's public data (data.js) */
export function renderLlms(data) {
  const t = Object.fromEntries((data.totals ?? []).map(x => [x.stack, x]));
  const totalsLine = ['glazyr', 'playwright', 'cdp'].filter(s => t[s]).map(s => `${t[s].label} ${fmt(t[s].tokens)}`).join(' \u00b7 ');
  return `# Mieruka (mieruka-online)

> Mieruka (\u898b\u3048\u308b\u5316, "making visible") is a neutral measurement tool for browser-agent stacks. It runs the same browser tasks through multiple agent and browser stacks and scores tokens per correctly completed task, with a verifiable public receipt for every run. It measures; it does not rank stacks as winners or losers.

## What it measures

- Tokens per correctly completed task: the tokens a stack served on a run that an independent verifier passed. A run that did not complete its task has no finite tokens per correct task.
- Every run has a public receipt: the stack, the token counts, the latency, the verifier's verdict and the evidence it used.

## Committed benchmark (scripted, no model in the loop)

- 4 scripted tasks (S1 form submit, S2 multi-page research with citations, S3 session stitch, S4 plain-text extraction), run on each stack by the harness's fixed script.
- Per-stack token totals across the 4 tasks: ${totalsLine} tokens.
- Receipts back every number: ${SITE_URL}/receipts
- The committed table: ${SITE_URL}/ and ${SITE_URL}/dashboard

## Hosted agent suite (agent-suite-v1)

A separate dataset from the committed table, never merged with it: a model (gemini-3.5-flash) drives every stack through the same task text, with the same model and the same caps. Each cell is one hosted receipt.

- Stacks (6): ${SUITE_STACK_LABELS.join(', ')}.
- A1 \u2014 agent form submission: fill in and submit the httpbin pizza order form with specified values; it passes only if the form's /post echo shows every value.
- A4 \u2014 agent extraction: give the opening paragraph of Wikipedia's "Plain text" article word for word; it is checked against the paragraph the verifier fetches independently.
- S3 has no agent version (an agent loop cannot be killed and resumed mid-flight), so the suite does not attempt it.
- Results, as published at ${SITE_URL}/agent-suite:
${AGENT_SUITE_SCOREBOARD.join('\n')}

## Labels

- PASS: the verifier confirmed the expected end state.
- FAIL: the agent acted and missed the expected end state.
- No verdict \u2014 provider error: the run ended on a model-provider failure (for example a rate limit or an overloaded model, after bounded retries). It is not a measurement of the stack and is left out of pass/fail tallies; it is never counted as a failure.
- Cannot attempt: the stack is structurally ineligible for the task under the run's caps; for example, the page read alone exceeds the token cap before the first model call. Its reason is always shown with it, and it is left out of pass/fail tallies.

## Pages

- [Home: the committed table](${SITE_URL}/)
- [Dashboard](${SITE_URL}/dashboard)
- [Receipts](${SITE_URL}/receipts)
- [Hosted agent suite](${SITE_URL}/agent-suite)
- [Hosted runs](${SITE_URL}/hosted)
- [Run a task](${SITE_URL}/run)
- [Privacy](${SITE_URL}/privacy)
- [Source](${REPO_URL})
`;
}
