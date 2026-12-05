/**
 * cdp-session.js — the raw CDP stack for hosted tasks (the no-tooling floor).
 *
 * The page representation is the one harness/adapters/cdp.js defines: the full serialised DOM,
 * DOM.getDocument { depth: -1, pierce: true }, on every navigate and every read, counted with the same
 * counter (recordCdp, cl100k_base). Nothing is paged, filtered or shortened here; the agent loop's own
 * MAX_RESULT_CHARS limit (disclosed on every receipt) applies to it as to every stack.
 *
 * Actions are what a raw CDP agent can do without page tooling: navigate to a URL; click the element whose
 * visible text matches; type into a field found by label, name or placeholder; click a submit button. Each
 * action returns a one-line confirmation (recorded); the model reads the DOM again with read.
 */
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import os from 'os';
import path from 'path';

export const STACK_ID = 'cdp';
export const DOM_REQUEST = { method: 'DOM.getDocument', params: { depth: -1 } };   // the request string harness/adapters/cdp.js records

export class CdpActionError extends Error {
  constructor(verb, message) { super(`${verb}: ${message}`); this.name = 'CdpActionError'; }
}

/** XPath string literal for any text (concat() when it holds both quote kinds). */
export function xpathLiteral(s) {
  const t = String(s);
  if (!t.includes("'")) return `'${t}'`;
  if (!t.includes('"')) return `"${t}"`;
  return `concat(${t.split("'").map(p => `'${p}'`).join(`, "'", `)})`;
}

/** Clickable elements whose visible text (or value / aria-label / title) equals the target, ignoring case and spacing. */
export function clickXPath(target) {
  const norm = 'translate(normalize-space(%s), "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")';
  const want = xpathLiteral(String(target).replace(/\s+/g, ' ').trim().toLowerCase());
  const eq = expr => `${norm.replace('%s', expr)}=${want}`;
  return `//*[self::a or self::button or @role="button" or @role="link" or self::input[@type="submit" or @type="button"]][${eq('.')} or ${eq('@value')} or ${eq('@aria-label')} or ${eq('@title')}]`;
}

export function fieldXPath(field) {
  const f = xpathLiteral(String(field).trim());
  return `//input[@name=${f} or @id=${f} or @placeholder=${f} or @aria-label=${f}] | //textarea[@name=${f} or @id=${f} or @placeholder=${f} or @aria-label=${f}] | //label[normalize-space(.)=${f}]//input | //input[@id=//label[normalize-space(.)=${f}]/@for]`;
}

/**
 * @param {{ page: object, cdp: { send: Function }, counter: object }} p   page: puppeteer Page; cdp: its CDP session
 */
export function createCdpSession({ page, cdp, counter }) {
  const state = { lastRead: '', lastResponse: '' };
  const record = (tool, request, text, startMs) => { counter.recordCdp(JSON.stringify(request), text, tool, startMs); state.lastResponse = text; return text; };
  const fail = (verb, tool, request, message, startMs) => { record(tool, request, `Error: ${message}`, startMs); throw new CdpActionError(verb, message); };

  async function dom(tool, request, startMs) {
    const text = JSON.stringify(await cdp.send('DOM.getDocument', { depth: -1, pierce: true }));
    state.lastRead = text;
    return record(tool, request, text, startMs);
  }

  /** First element an XPath finds, as an element handle (DOM.performSearch, a CDP-only query). */
  async function find(xpath) {
    const { searchId, resultCount } = await cdp.send('DOM.performSearch', { query: xpath, includeUserAgentShadowDOM: false });
    try {
      if (!resultCount) return null;
      const { nodeIds } = await cdp.send('DOM.getSearchResults', { searchId, fromIndex: 0, toIndex: Math.min(resultCount, 20) });
      for (const nodeId of nodeIds) {
        try { const { model } = await cdp.send('DOM.getBoxModel', { nodeId }); if (model?.width > 0 && model?.height > 0) return { nodeId, model }; } catch { /* not rendered */ }
      }
      return null;
    } finally { await cdp.send('DOM.discardSearchResults', { searchId }).catch(() => {}); }
  }

  async function clickAt(verb, xpath, label, startMs) {
    const request = { method: 'Input.dispatchMouseEvent', params: { target: label } };
    const hit = await find(xpath);
    if (!hit) fail(verb, request.method, request, `no visible element matches ${JSON.stringify(label)}`, startMs);
    await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId: hit.nodeId }).catch(() => {});
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId: hit.nodeId });   // viewport coordinates after the scroll
    const q = model.border ?? model.content;
    const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
    const before = page.url();
    const nav = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 16_000 }).catch(() => null);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await Promise.race([nav, new Promise(r => setTimeout(r, 1500))]);   // a click that navigates starts within 1.5 s
    if (page.url() !== before) await nav;
    return record(request.method, request, `clicked ${JSON.stringify(label)}; now at ${page.url()}`, startMs);
  }

  return {
    get lastRead() { return state.lastRead; },
    get lastResponse() { return state.lastResponse; },

    async navigate(url) {
      const startMs = Date.now();
      const request = { method: 'Page.navigate+DOM.getDocument', params: { url } };
      try { await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 }); }
      catch (e) { fail('navigate', request.method, request, `navigation failed: ${e.message}`, startMs); }
      return dom(request.method, request, startMs);
    },

    async read() {
      return dom('DOM.getDocument', DOM_REQUEST, Date.now());
    },

    async click(target) {
      return clickAt('click', clickXPath(target), String(target), Date.now());
    },

    async type(field, text) {
      const startMs = Date.now();
      const request = { method: 'Input.insertText', params: { field, text } };
      const hit = await find(fieldXPath(field));
      if (!hit) fail('type', request.method, request, `no visible text field matches ${JSON.stringify(field)} (label, name, id or placeholder)`, startMs);
      await cdp.send('DOM.focus', { nodeId: hit.nodeId });
      await cdp.send('Input.insertText', { text });
      return record(request.method, { method: 'Input.insertText', params: { text } }, `typed ${text.length} characters into ${JSON.stringify(field)}`, startMs);
    },

    async submit() {
      return clickAt('submit', '//button[@type="submit" or not(@type)] | //input[@type="submit"]', 'submit button', Date.now());
    },

    async extract(_name, { pattern, source = 'read' }) {
      const hit = pattern.exec(source === 'last' ? state.lastResponse : state.lastRead);
      return hit ? (hit[1] ?? hit[0]) : '';
    },
  };
}

function resolveChromiumPath() {
  if (process.env.CDP_CHROME_PATH) return process.env.CDP_CHROME_PATH;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  const builds = fs.existsSync(base) ? fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])) : [];
  for (const d of builds) for (const exe of [path.join(base, d, 'chrome-linux', 'chrome'), path.join(base, d, 'chrome-win64', 'chrome.exe')]) if (fs.existsSync(exe)) return exe;
  throw new Error(`No Chromium executable found under ${base}; set CDP_CHROME_PATH`);
}

/** Launch headless Chromium, hand a raw CDP session to run(session, { page }), close the browser. */
export async function runCdpSession({ counter, run, launch = puppeteer.launch.bind(puppeteer) }) {
  const browser = await launch({ executablePath: resolveChromiumPath(), headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });   // the AX Tree stack's viewport
    const cdp = await page.createCDPSession();
    await cdp.send('DOM.enable');
    return await run(createCdpSession({ page, cdp, counter }), { page });
  } finally {
    await browser.close().catch(() => {});
  }
}
