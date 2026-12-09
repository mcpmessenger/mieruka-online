/**
 * stagehand.js — the Stagehand stack for hosted tasks: @browserbasehq/stagehand (pinned, installed on the runner
 * image under /opt/mieruka/stagehand) on a local Chromium, driven by the harness's agent loop like every tool stack.
 *
 *   navigate / read   page.goto, then page.snapshot(): Stagehand's accessibility-tree snapshot (formattedTree) is
 *                     the page representation the agent receives
 *   click / type /    stagehand.act("..."): Stagehand picks the element itself, with its own model call over its own
 *   submit            snapshot of the page
 *
 * Accounting, the same units as every stack (harness/counter.js, cl100k_base):
 *   served tokens  each verb: tokensIn = its arguments, tokensOut = what it returned (the snapshot, or act's result);
 *                  each model call act() makes: tokensOut = the prompt Stagehand sent (system prompt + messages, its
 *                  page snapshot included); images in a prompt are recorded as a count and size, never as tokens
 *   model tokens   the agent's calls (runTaskAgent) plus every act() call, from the provider's usage
 * act()'s model calls go through the client-side model hook (Stagehand's `model: { generate }`), so the harness
 * makes them itself, with the visitor's model and key, in this process: the key never enters the browser.
 * Telemetry: none is configured (Stagehand sends traces only to a configured endpoint) and no Browserbase key is
 * given, so the SDK talks only to the local browser.
 */
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { MODELS, post, withProviderRetry, errorClass, isProviderErrorText, recordedError } from './providers.js';
import { countTokens } from '../counter.js';

export const STACK_ID = 'stagehand';
export const STAGEHAND_DIR = process.env.MIERUKA_STAGEHAND_DIR ?? '/opt/mieruka/stagehand';
export const ACT_NOTE = 'Stagehand\u2019s act() makes its own model call over its own page snapshot for each click, type and submit; those prompts are counted as served tokens and their usage as model tokens.';
export const PROVIDERS_SUPPORTED = ['google'];   // the client-side model hook is implemented for Gemini

/** A cap reached inside act(): named like the counter's cap error, so the agent loop records a cap stop, not an error. */
export class StagehandCapError extends Error { constructor(m) { super(m); this.name = 'TokenCapError'; } }

/** The installed SDK's version, from its own package.json (null when it cannot be read). */
export function installedVersion(dir = STAGEHAND_DIR) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', '@browserbasehq', 'stagehand', 'package.json'), 'utf8')).version ?? null; } catch { return null; }
}

/** The pinned SDK, from its own install directory (not the harness's node_modules). */
export async function loadStagehand(dir = STAGEHAND_DIR) {
  return import(pathToFileURL(path.join(dir, 'node_modules', '@browserbasehq', 'stagehand', 'dist', 'index.mjs')).href);
}

const blocks = c => (Array.isArray(c) ? c : [c]).filter(Boolean);
const textOf = c => blocks(c).map(b => b.type === 'text' ? b.text
  : b.type === 'tool_use' ? `${b.name} ${JSON.stringify(b.input ?? {})}`
  : b.type === 'tool_result' ? blocks(b.content).filter(x => x.type === 'text').map(x => x.text).join('\n') : '').join('\n');

/** The schema without its top-level $schema dialect label (a label, not a constraint). */
export const withoutDialect = s => { if (!s || typeof s !== 'object') return s; const { $schema: _d, ...rest } = s; return rest; };

/** Stagehand's generate params -> a Gemini generateContent body. */
export function geminiRequest(params, spec) {
  const names = new Map();
  const part = b => {
    if (b.type === 'text') return { text: b.text };
    if (b.type === 'image') return { inlineData: { mimeType: b.mimeType, data: b.data } };
    if (b.type === 'tool_use') { names.set(b.id, b.name); return { functionCall: { name: b.name, args: b.input ?? {} } }; }
    if (b.type === 'tool_result') return { functionResponse: { name: names.get(b.toolUseId) ?? 'tool', response: { content: textOf(b.content), ...(b.isError ? { isError: true } : {}) } } };
    return { text: '' };
  };
  const body = {
    contents: (params.messages ?? []).map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: blocks(m.content).map(part) })),
    generationConfig: {
      maxOutputTokens: spec?.maxTokens ?? 8192,
      ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
      ...(params.stopSequences?.length ? { stopSequences: params.stopSequences } : {}),
      ...(spec?.thinking ? { thinkingConfig: { thinkingLevel: spec.thinking } } : {}),
      ...(params.responseFormat ? { responseMimeType: 'application/json', responseJsonSchema: withoutDialect(params.responseFormat.schema) } : {}),
    },
  };
  if (params.systemPrompt) body.systemInstruction = { parts: [{ text: params.systemPrompt }] };
  if (params.tools?.length) body.tools = [{ functionDeclarations: params.tools.map(t => ({ name: t.name, description: t.description ?? '', parametersJsonSchema: t.inputSchema })) }];
  return body;
}

/** A Gemini response -> Stagehand's generate result. */
export function stagehandResult(j, params) {
  const parts = j.candidates?.[0]?.content?.parts ?? [];
  if (!parts.length && j.promptFeedback?.blockReason) throw new Error(`model API refused the request: ${j.promptFeedback.blockReason}`);
  let n = 0;
  const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
  const content = [
    ...(text ? [{ type: 'text', text }] : []),
    ...parts.filter(p => p.functionCall).map(p => ({ type: 'tool_use', id: `${p.functionCall.name}#${n++}`, name: p.functionCall.name, input: p.functionCall.args ?? {} })),
  ];
  const u = j.usageMetadata ?? {};
  const usage = { inputTokens: u.promptTokenCount ?? 0, outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
  usage.totalTokens = usage.inputTokens + usage.outputTokens;
  const base = { role: 'assistant', content: content.length ? content : [{ type: 'text', text: '' }], stopReason: j.candidates?.[0]?.finishReason ?? 'unknown', usage };
  if (params.responseFormat) {
    let structured;
    try { structured = JSON.parse(text); } catch { throw new Error(`the model's answer to Stagehand was not the JSON its schema asked for: ${text.slice(0, 200)}`); }
    return { ...base, outputFormat: 'json_schema', structuredContent: structured };
  }
  return { ...base, outputFormat: 'text' };
}

/**
 * The client-side model hook for Stagehand: every act() model call, made here and recorded.
 * usage: { input, output, calls, images, imageBytes } accumulated; counter: the run's served counter.
 */
export function clientModel({ provider, model, apiKey, counter, usage, caps, agentUsage = () => ({ input: 0, output: 0 }), fetchImpl = fetch, deadline = Infinity, now = Date.now, sleep }) {
  if (!PROVIDERS_SUPPORTED.includes(provider)) throw new Error(`the Stagehand stack runs on ${PROVIDERS_SUPPORTED.join(', ')} models in this build (asked: ${provider})`);
  const spec = (MODELS[provider] ?? []).find(m => m.id === model) ?? null;
  return {
    async generate(params) {
      const a = agentUsage();
      const modelTokens = a.input + a.output + usage.input + usage.output;
      if (modelTokens > caps.tokens) throw new StagehandCapError(`token cap (${caps.tokens.toLocaleString('en-US')} tokens) reached: ${modelTokens} model tokens`);
      const startMs = Date.now();
      const prompt = [params.systemPrompt ?? '', ...(params.messages ?? []).map(m => `${m.role}: ${textOf(m.content)}`)].join('\n');
      for (const m of params.messages ?? []) for (const b of blocks(m.content)) if (b.type === 'image') { usage.images++; usage.imageBytes += Math.floor(String(b.data ?? '').length * 3 / 4); }
      counter.recordCdp('', prompt, 'stagehand act: model call', startMs);   // what the stack served to a model
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const body = geminiRequest(params, spec);
      const call = usage.calls + 1;
      // provider retry (amendment 2026-12-06): 429/503 only, same model, never past the run's wall clock
      let j;
      try {
        j = await withProviderRetry(() => post(fetchImpl, url, { 'x-goog-api-key': apiKey }, body, apiKey), {
          canRetry: delayMs => now() + delayMs < deadline,
          record: x => { (usage.retries ??= []).push(Object.assign(x, { actCall: call })); },   // the same object: its outcome is filled in later
          now,
          ...(sleep ? { sleep } : {}),
        });
      } catch (e) {
        // amendment v2 forensics for an act() call that ended on a provider error
        if (isProviderErrorText(e?.message)) {
          const mine = (usage.retries ?? []).filter(x => x.actCall === call);
          usage.providerFailure = { source: 'stagehand act()', actCall: call, errorClass: errorClass(e), error: recordedError(e.message), payloadTokens: countTokens(prompt), payloadChars: prompt.length,
            atMs: now(), attempts: mine.length + 1, retries: mine };
        }
        throw e;
      }
      const out = stagehandResult(j, params);
      usage.input += out.usage.inputTokens; usage.output += out.usage.outputTokens; usage.calls++;
      return out;
    },
  };
}

/** The verb session the agent loop drives. sh: a Stagehand instance; page: its Page. */
export function createStagehandSession({ sh, page, counter }) {
  const state = { lastRead: '', lastResponse: '' };
  const record = (tool, request, text, startMs) => { counter.recordCdp(JSON.stringify(request), text, tool, startMs); state.lastResponse = text; return text; };
  const fail = (verb, tool, request, message, startMs) => { record(tool, request, `Error: ${message}`, startMs); throw Object.assign(new Error(`${verb}: ${message}`), { name: 'StagehandActionError' }); };
  const snap = async (tool, request, startMs) => { const s = await page.snapshot(); state.lastRead = s.formattedTree; return record(tool, request, s.formattedTree, startMs); };
  async function act(verb, instruction, options, request) {
    const startMs = Date.now();
    let r;
    try { r = await sh.act(instruction, options); }
    catch (e) {   // Stagehand may wrap the hook's error: a cap is recognised by its name or its message
      if (e?.name === 'TokenCapError' || e?.cause?.name === 'TokenCapError' || /token cap \(/.test(e?.message ?? '')) throw Object.assign(new Error(e.message), { name: 'TokenCapError' });
      // a provider error in act()'s own model call (after its retries) ends the run as a provider error, not a click error
      const pm = String(e?.message ?? '').match(/model API (?:error (?:429|500|502|503|504)\b|unreachable\b)[^\n]*/);
      if (pm) throw Object.assign(new Error(pm[0]), { name: 'ProviderError' });
      fail(verb, 'stagehand.act', request, e.message, startMs);
    }
    const d = r?.data ?? {};
    if (d.success === false) fail(verb, 'stagehand.act', request, d.message || 'act() did not succeed', startMs);
    return record('stagehand.act', request, `${d.message || 'done'}${d.actionDescription ? ` (${d.actionDescription})` : ''}; now at ${await page.url()}`, startMs);
  }
  return {
    get lastRead() { return state.lastRead; },
    get lastResponse() { return state.lastResponse; },
    async navigate(url) {
      const startMs = Date.now();
      const request = { method: 'page.goto+page.snapshot', url };
      try { await page.goto(url); } catch (e) { fail('navigate', request.method, request, `navigation failed: ${e.message}`, startMs); }
      return snap(request.method, request, startMs);
    },
    async read() { return snap('page.snapshot', { method: 'page.snapshot' }, Date.now()); },
    async click(target) { return act('click', `click ${JSON.stringify(String(target))}`, undefined, { instruction: `click ${JSON.stringify(String(target))}` }); },
    async type(field, text) {
      const instruction = `type %text% into the ${JSON.stringify(String(field))} field`;
      return act('type', instruction, { variables: { text: String(text) } }, { instruction, chars: String(text).length });
    },
    async submit() { return act('submit', 'click the submit button', undefined, { instruction: 'click the submit button' }); },
    async extract(_name, { pattern, source = 'read' }) { const hit = pattern.exec(source === 'last' ? state.lastResponse : state.lastRead); return hit ? (hit[1] ?? hit[0]) : ''; },
  };
}

/** The page state for the verifier, from the browser itself (page-state/v2), not Stagehand's snapshot. */
export async function readStagehandPageState(page) {
  const v = await page.evaluate(() => JSON.stringify({ url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 200000) }));
  const s = typeof v === 'string' ? JSON.parse(v) : v;
  if (!s || typeof s.url !== 'string' || typeof s.text !== 'string') throw new Error('the page state read returned no url/text');
  return s;
}

/**
 * Launch the local browser, create Stagehand with the client-side model hook, hand the verb session to
 * run(session, { readPageState }), close everything. Returns the stack's facts for the receipt.
 */
export async function runStagehandSession({ job, apiKey, counter, run, agentUsage, chromiumPath = process.env.CDP_CHROME_PATH, sdk = null, version = installedVersion() }) {
  const { localBrowser, Stagehand } = sdk ?? await loadStagehand();
  const usage = { input: 0, output: 0, calls: 0, images: 0, imageBytes: 0, retries: [] };
  const model = clientModel({ provider: job.provider, model: job.model, apiKey, counter, usage, caps: job.caps, agentUsage, deadline: Date.now() + job.caps.wallClockMs });
  const browser = await localBrowser.launch({ executablePath: chromiumPath, headless: true, chromiumSandbox: false, viewport: { width: 1280, height: 900 } });
  let sh = null;
  try {
    sh = await Stagehand.create({ browser, model, logging: { level: 'off' } });
    const [page] = await browser.context.pages();
    await run(createStagehandSession({ sh, page, counter }), { readPageState: () => readStagehandPageState(page) });
  } finally {
    await sh?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
  return { adapter: 'harness/hosted/stagehand.js', package: '@browserbasehq/stagehand', version, actModelUsage: { input: usage.input, output: usage.output }, actModelCalls: usage.calls,
    images: { count: usage.images, bytes: usage.imageBytes }, actRetries: usage.retries, providerFailure: usage.providerFailure ?? null, actNote: ACT_NOTE };
}
