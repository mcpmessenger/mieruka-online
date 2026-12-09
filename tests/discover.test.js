// Agent discoverability (directive 2026-12-09): /robots.txt, /sitemap.xml and /llms.txt at the site root.
// Fences: figures only from the published tables; neutral wording; no-verdict never called a failure.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { build, vercelConfig } from '../app/public/build.js';
import { SITE_URL, AGENT_SUITE_SCOREBOARD } from '../app/public/discover.js';
import { AGENT_SUITE_INDEX } from '../app/public/agent-suite-index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, 'app', 'state', 'runs.json');
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(RUNS)).digest('hex').toUpperCase();
let out, files, data, before;
beforeAll(() => {
  before = hash();
  out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mieruka-discover-')), 'public-dist');
  ({ files, data } = build({ stateDir: path.join(ROOT, 'app', 'state'), outDir: out }));
});
const read = f => fs.readFileSync(path.join(out, f), 'utf8');

test('the three files are written at the root and served as files, not clean-URL pages', () => {
  for (const f of ['robots.txt', 'sitemap.xml', 'llms.txt']) expect(files).toContain(f);
  const cfg = vercelConfig(files);
  for (const f of ['robots.txt', 'sitemap.xml', 'llms.txt']) expect(cfg.overrides[f]).toBeUndefined();
});

test('robots.txt allows all crawlers and points to the sitemap', () => {
  expect(read('robots.txt')).toBe(`User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
});

test('sitemap.xml: well-formed, absolute URLs, every public page the build writes plus the dynamic public routes', () => {
  const xml = read('sitemap.xml');
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
  expect(xml.trim().endsWith('</urlset>')).toBe(true);
  const locs = [...xml.matchAll(/<url><loc>([^<]+)<\/loc><\/url>/g)].map(m => m[1]);
  expect(xml.match(/<url>/g)).toHaveLength(locs.length);
  expect(new Set(locs).size).toBe(locs.length);
  for (const l of locs) expect(l.startsWith(`${SITE_URL}/`)).toBe(true);
  const paths = locs.map(l => l.slice(SITE_URL.length));
  for (const p of ['/', '/dashboard', '/receipts', '/run', '/privacy', '/hosted', '/agent-suite']) expect(paths).toContain(p);
  for (const r of data.receipts) expect(paths).toContain(`/receipts/${r.id}`);
  for (const c of AGENT_SUITE_INDEX.cells) expect(paths).toContain(`/receipts/${c.receiptId}`);
  for (const f of files.filter(f => /^editions\/.+\.html$/.test(f))) expect(paths).toContain(`/${f.slice(0, -5)}`);
  expect(paths).not.toContain('/404');
});

describe('llms.txt', () => {
  test('what Mieruka is, and the committed totals computed from the same data the home page renders', () => {
    const t = read('llms.txt');
    expect(t).toMatch(/^# Mieruka \(mieruka-online\)\n\n> Mieruka .* is a neutral measurement tool/);
    expect(t).toContain('scores tokens per correctly completed task, with a verifiable public receipt for every run');
    expect(t).toContain('- Per-stack token totals across the 4 tasks: Glazyr MCP 52,790 \u00b7 Playwright MCP 312,403 \u00b7 raw CDP 3,885,586 tokens.');
    const byStack = Object.fromEntries(data.totals.map(x => [x.stack, x.tokens]));
    expect(byStack).toEqual({ glazyr: 52790, playwright: 312403, cdp: 3885586 });
    expect(t).toContain(`- Receipts back every number: ${SITE_URL}/receipts`);
  });
  test('the agent-suite scoreboard exactly as published, the six stacks, the task lines and the links', () => {
    const t = read('llms.txt');
    for (const line of AGENT_SUITE_SCOREBOARD) expect(t).toContain(line);
    expect(t).toContain('- Stacks (6): Glazyr MCP, Playwright MCP, AX Tree, raw CDP, Browser Use, Stagehand.');
    expect(t).toMatch(/^- A1 \u2014 agent form submission: /m);
    expect(t).toMatch(/^- A4 \u2014 agent extraction: /m);
    expect(t).toContain(`${SITE_URL}/agent-suite`);
    expect(t).toContain(`[Home: the committed table](${SITE_URL}/)`);
  });
  test('the honest labels are defined; no-verdict is never called a failure; cannot-attempt keeps its reason', () => {
    const t = read('llms.txt');
    expect(t).toMatch(/^- No verdict \u2014 provider error: the run ended on a model-provider failure.*never counted as a failure\.$/m);
    expect(t).toMatch(/^- Cannot attempt: the stack is structurally ineligible.*the page read alone exceeds the token cap before the first model call\. Its reason is always shown with it/m);
    expect(t).toContain('Cannot attempt \u2014 raw CDP (the page read exceeds the token cap before the first model call)');
  });
  test('fences: no banned headline, no figure outside the published tables, neutral wording', () => {
    const t = read('llms.txt');
    for (const banned of ['8,775', '8775', '130,993', '130993', '114,737', '7,108', '6,804']) expect(t).not.toContain(banned);
    expect(t).not.toMatch(/\b(win|wins|winner|winning|won|best|worst|beats?|loses?|loser|losing|crown)\b/i);
    expect(t).toContain('it does not rank stacks as winners or losers');   // the one place the words appear: saying it doesn't
    // every number in the file is one of the authorized figures, or part of a name, a task id or a URL
    const prose = t.replace(/https?:\/\/\S+/g, ' ').replace(/gemini-3\.5-flash|agent-suite-v1|\/post|\b[ASM]\d\b/g, ' ');
    const numbers = [...prose.matchAll(/\d[\d,]*/g)].map(m => m[0]);
    expect(new Set(numbers)).toEqual(new Set(['4', '52,790', '312,403', '3,885,586', '6', '7', '2', '1']));
  });
  test('runs.json is byte-identical after the build', () => {
    expect(hash()).toBe(before);
    expect(hash()).toBe('FE4E4766BC58C77EF566C63CF8DFD40BBEE26487948C2EBA4C294D7348455582');
  });
});
