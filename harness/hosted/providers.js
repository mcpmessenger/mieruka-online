/**
 * providers.js — one model call, normalised, for the hosted task agent.
 *
 * MODELS is the one place model IDs live: provider → the models a visitor may choose, first entry the
 * provider default (used when no model is chosen). The intake accepts only these IDs, the /run page lists
 * them (from GET /api/models), and the runner calls exactly the chosen one: there is no fallback. A model
 * the provider rejects fails the run with the provider's reason.
 *
 * The visitor's key is a parameter of each call, held by the caller in memory; it is never logged,
 * stored or returned, and any error text is passed through redact() before it leaves this module.
 *
 * Per-model request settings (server-side only, never sent to the page):
 *   maxTokens  the output budget per model call (thinking models need room beyond 1,024)
 *   openai     extra Chat Completions fields; GPT-6 Luna calls functions only with reasoning_effort "none"
 *              and takes max_completion_tokens
 *   thinking   Gemini thinking level
 */
export const PROVIDER_LABELS = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google (Gemini)' };
export const MODELS = {
  anthropic: [
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', maxTokens: 4096 },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', maxTokens: 8192 },
  ],
  openai: [
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna (fast)', maxTokens: 4096, openai: { reasoning_effort: 'none', tokensField: 'max_completion_tokens' } },
  ],
  google: [
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', maxTokens: 8192, thinking: 'low' },
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', maxTokens: 8192, thinking: 'low' },
  ],
};
export const DEFAULT_MODELS = Object.fromEntries(Object.entries(MODELS).map(([p, ms]) => [p, ms[0].id]));
export const MODEL_API_HOSTS = { anthropic: 'api.anthropic.com', openai: 'api.openai.com', google: 'generativelanguage.googleapis.com' };
export const PROVIDERS = Object.keys(MODELS);

/** The public list for the /run page: provider ids and labels, model ids and labels only. */
export function publicModelList() {
  return { providers: PROVIDERS.map(p => ({ id: p, label: PROVIDER_LABELS[p], defaultModel: DEFAULT_MODELS[p], models: MODELS[p].map(m => ({ id: m.id, label: m.label })) })) };
}

/** The model a job runs: the provider default when none is chosen; an error when the choice is not offered. */
export function resolveModel(provider, model) {
  if (!PROVIDERS.includes(provider)) return { problem: `provider must be one of ${PROVIDERS.join(', ')}` };
  if (model === undefined || model === null || model === '') return { model: DEFAULT_MODELS[provider] };
  const offered = MODELS[provider].map(m => m.id);
  if (typeof model !== 'string' || !offered.includes(model)) return { problem: `model ${JSON.stringify(String(model).slice(0, 80))} is not offered for provider ${provider} (offered: ${offered.join(', ')})` };
  return { model };
}

const modelSpec = (provider, model) => (MODELS[provider] ?? []).find(m => m.id === model) ?? null;

/** Remove every occurrence of the key (and any 12+ character slice of it) from a string. */
export function redact(text, key) {
  let s = String(text ?? '');
  if (!key) return s;
  s = s.split(key).join('[redacted]');
  for (let i = 0; i + 12 <= key.length; i += 6) s = s.split(key.slice(i, i + 12)).join('[redacted]');
  return s;
}

/** A provider key's shape, checked at intake (no network). */
export function keyShapeProblem(provider, key) {
  if (!PROVIDERS.includes(provider)) return `provider must be one of ${PROVIDERS.join(', ')}`;
  if (typeof key !== 'string' || key.length < 20 || key.length > 400 || /\s/.test(key)) return 'the API key is missing or malformed';
  if (provider === 'anthropic' && !key.startsWith('sk-ant-')) return 'an Anthropic key starts with sk-ant-';
  if (provider === 'openai' && !key.startsWith('sk-')) return 'an OpenAI key starts with sk-';
  if (provider === 'google' && (key.startsWith('sk-') || !/^[A-Za-z0-9._-]+$/.test(key))) return 'a Gemini API key is the key from Google AI Studio (letters, digits, - and _)';
  return null;
}

/**
 * @param {{ provider: string, model: string, apiKey: string, system: string, messages: object[], tools: object[], maxTokens?: number, fetchImpl?: Function }} p
 *   messages / tools use the neutral shape below; tool results are { role:'tool', id, content }.
 * @returns {Promise<{ text: string, toolCalls: { id: string, name: string, input: object }[], usage: { input: number, output: number }, stop: string, assistant: object }>}
 */
export async function callModel({ provider, model, apiKey, system, messages, tools, maxTokens, fetchImpl = fetch }) {
  const spec = modelSpec(provider, model);
  const budget = maxTokens ?? spec?.maxTokens ?? 1024;
  if (provider === 'anthropic') return callAnthropic({ model, apiKey, system, messages, tools, maxTokens: budget, fetchImpl });
  if (provider === 'openai') return callOpenAI({ model, apiKey, system, messages, tools, maxTokens: budget, fetchImpl, spec });
  if (provider === 'google') return callGemini({ model, apiKey, system, messages, tools, maxTokens: budget, fetchImpl, spec });
  throw new Error(`unknown provider ${provider}`);
}

/**
 * Provider errors (amendment 2026-12-06, docs/amendments/2026-12-06-provider-retry.md).
 *
 * A run that ends on a provider error has no verdict: it is not a FAIL, it is left out of pass/fail tallies, and its
 * tokens per correct task stay null. The classification is read from the run's recorded error text, so receipts
 * recorded before the amendment are classified by the same rule as new ones (their records are never rewritten).
 * Provider error = the model API answered 429, 500, 502, 503 or 504, or could not be reached.
 * Retried (same model, no fallback): 429, 503 and, since amendment v2 (2026-12-08), a timeout with no response at all
 * (RETRY_CLASSES), up to 4 times per model call, 15 / 30 / 60 / 120 s apart,
 * never past the run's wall-clock or model-call caps.
 */
export const PROVIDER_ERROR_RE = /^(?:model API (?:error (?:429|500|502|503|504)\b|unreachable\b|timeout after a partial response\b)|Model(?:RateLimit|Provider)Error: status_code: (?:429|500|502|503|504)\b)/;   // the second form: Browser Use's own model client
export const NO_VERDICT = 'no-verdict-provider-error';
export const NO_VERDICT_LABEL = 'No verdict \u2014 provider error';
export const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000];
/**
 * Error classes of a model API call (amendment v2, 2026-12-08, docs/amendments/2026-12-08-timeout-retry.md):
 *   '429' / '500' / … the HTTP status the API answered with
 *   'timeout-no-response'       no response at all (no status line, no headers) within the request timeout
 *   'timeout-partial-response'  the response had started (status and headers received) when the timeout hit
 *   'unreachable'               the connection failed (DNS, reset, refused) before any response
 * Retried: exactly RETRY_CLASSES. A partial-response timeout is never retried.
 */
export const RETRY_CLASSES = ['429', '503', 'timeout-no-response'];
export const RETRY_STATUSES = [429, 503];   // the HTTP part of RETRY_CLASSES
export const REQUEST_TIMEOUT_MS = 120_000;
export const errorClass = e => e?.errorClass ?? (Number.isInteger(e?.status) ? String(e.status) : null);
export const isProviderErrorText = text => PROVIDER_ERROR_RE.test(String(text ?? ''));
export const isRetryable = e => RETRY_CLASSES.includes(errorClass(e));
/**
 * Recorded error text (ruling 2026-12-09, receipt fidelity only): an error that carries quota text is kept whole, so its
 * quota metric and quota id survive into the receipt; any other error is cut to 300 characters as before.
 */
export const QUOTA_TEXT_RE = /quota/i;
export const recordedError = msg => { const s = String(msg ?? ''); return QUOTA_TEXT_RE.test(s) ? s.slice(0, 8000) : s.slice(0, 300); };
/** Gemini's QuotaFailure details (error.details[].violations[]) as text: the metric and the quota id of each. */
export function quotaViolationsText(json) {
  const v = (json?.error?.details ?? []).flatMap(d => Array.isArray(d?.violations) ? d.violations : []).filter(x => x && (x.quotaMetric || x.quotaId));
  return v.length ? ` [quota violations: ${v.map(x => `metric=${x.quotaMetric ?? 'unknown'} id=${x.quotaId ?? 'unknown'}`).join('; ')}]` : '';
}
const isTimeout = e => e?.name === 'TimeoutError' || (e?.name === 'AbortError' && /timeout/i.test(String(e?.message ?? '')));

/**
 * One model call with the bounded retry. attempt(): the call. canRetry(delayMs): false when waiting delayMs and
 * calling again would pass a cap (then the error is thrown as it is). Each retry is recorded with record(); its
 * `outcome` is filled in when the next attempt ends: 'succeeded', or 'failed: <class>'.
 */
export async function withProviderRetry(attempt, { canRetry = () => true, record = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), delays = RETRY_DELAYS_MS, now = Date.now } = {}) {
  let last = null;
  for (let n = 0; ; n++) {
    try {
      const out = await attempt(n);
      if (last) last.outcome = 'succeeded';
      return out;
    } catch (e) {
      if (last) last.outcome = `failed: ${errorClass(e) ?? 'error'}`;
      const delayMs = delays[n];
      if (!isRetryable(e) || delayMs === undefined || !canRetry(delayMs)) throw e;
      last = { retry: n + 1, errorClass: errorClass(e), status: Number.isInteger(e.status) ? e.status : null, error: recordedError(e.message), delayMs, at: new Date(now()).toISOString(), outcome: null };
      record(last);
      await sleep(delayMs);
    }
  }
}

/** One model API POST: 120 s timeout; a non-2xx answer throws with the provider's message, key redacted. */
export async function post(fetchImpl, url, headers, body, apiKey) {
  let r;
  try { r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }); }
  catch (e) {
    // fetch() rejects before a response: nothing at all was received
    const cls = isTimeout(e) ? 'timeout-no-response' : 'unreachable';
    throw Object.assign(new Error(redact(`model API unreachable (${cls}): ${e.message}`, apiKey)), { errorClass: cls });
  }
  let text;
  try { text = await r.text(); }
  catch (e) {
    // the status line and headers had arrived: a partial response, never retried
    if (isTimeout(e)) throw Object.assign(new Error(redact(`model API timeout after a partial response (HTTP ${r.status} received): ${e.message}`, apiKey)), { errorClass: 'timeout-partial-response' });
    throw Object.assign(new Error(redact(`model API unreachable (response read failed after HTTP ${r.status}): ${e.message}`, apiKey)), { errorClass: 'unreachable' });
  }
  let json; try { json = JSON.parse(text); } catch { json = null; }
  if (!r.ok) {
    const msg = (json?.error?.message ?? text.slice(0, 300)) + quotaViolationsText(json);
    throw Object.assign(new Error(redact(`model API error ${r.status}: ${msg}`, apiKey)), { status: r.status });
  }
  return json;
}

// ── Anthropic Messages API ──────────────────────────────────────────────────
async function callAnthropic({ model, apiKey, system, messages, tools, maxTokens, fetchImpl }) {
  const toAnthropic = m => {
    if (m.role === 'tool') return { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.id, content: m.content, ...(m.isError ? { is_error: true } : {}) }] };
    if (m.role === 'assistant') return m.raw;
    return { role: 'user', content: m.content };
  };
  // consecutive tool results must be one user turn
  const out = [];
  for (const m of messages.map(toAnthropic)) {
    const last = out[out.length - 1];
    if (last && last.role === 'user' && Array.isArray(last.content) && Array.isArray(m.content) && m.content[0]?.type === 'tool_result' && last.content[0]?.type === 'tool_result') last.content.push(...m.content);
    else out.push(m);
  }
  const j = await post(fetchImpl, 'https://api.anthropic.com/v1/messages', { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, {
    model, max_tokens: maxTokens, system,   // no temperature: current models reject it
    tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    messages: out,
  }, apiKey);
  const text = (j.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  const toolCalls = (j.content ?? []).filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input ?? {} }));
  return { text, toolCalls, usage: { input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0 }, stop: j.stop_reason ?? 'unknown', assistant: { role: 'assistant', raw: { role: 'assistant', content: j.content ?? [] } } };
}

// ── OpenAI Chat Completions API ─────────────────────────────────────────────
async function callOpenAI({ model, apiKey, system, messages, tools, maxTokens, fetchImpl, spec }) {
  const { tokensField = 'max_tokens', ...extra } = spec?.openai ?? {};
  const msgs = [{ role: 'system', content: system }, ...messages.map(m => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: m.content };
    if (m.role === 'assistant') return m.raw;
    return { role: 'user', content: m.content };
  })];
  const j = await post(fetchImpl, 'https://api.openai.com/v1/chat/completions', { authorization: `Bearer ${apiKey}` }, {
    model, [tokensField]: maxTokens, ...extra, messages: msgs,
    tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
  }, apiKey);
  const msg = j.choices?.[0]?.message ?? {};
  const toolCalls = (msg.tool_calls ?? []).map(c => { let input = {}; try { input = JSON.parse(c.function?.arguments || '{}'); } catch { /* bad JSON from the model */ } return { id: c.id, name: c.function?.name, input }; });
  return { text: msg.content ?? '', toolCalls, usage: { input: j.usage?.prompt_tokens ?? 0, output: j.usage?.completion_tokens ?? 0 }, stop: j.choices?.[0]?.finish_reason ?? 'unknown', assistant: { role: 'assistant', raw: { role: 'assistant', content: msg.content ?? null, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) } } };
}

// ── Google Gemini API (generateContent) ─────────────────────────────────────
// The key travels in the x-goog-api-key header, never in the URL. Gemini names function responses by
// function name, so each call's id carries its name ("name#n"). The model turn is sent back exactly as
// returned (its parts, including any thought signatures), as the API requires.
export function geminiContents(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const part = { functionResponse: { name: String(m.id).split('#')[0], response: { content: m.content, ...(m.isError ? { error: true } : {}) } } };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.parts.every(p => p.functionResponse)) last.parts.push(part);   // one turn for consecutive results
      else out.push({ role: 'user', parts: [part] });
    } else if (m.role === 'assistant') out.push(m.raw);
    else out.push({ role: 'user', parts: [{ text: String(m.content ?? '') }] });
  }
  return out;
}

/** Gemini rejects an OBJECT schema with no properties: such a tool is declared without parameters. */
export function geminiTool(t) {
  const props = t.parameters?.properties ?? {};
  return { name: t.name, description: t.description, ...(Object.keys(props).length ? { parameters: t.parameters } : {}) };
}

async function callGemini({ model, apiKey, system, messages, tools, maxTokens, fetchImpl, spec }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const j = await post(fetchImpl, url, { 'x-goog-api-key': apiKey }, {
    systemInstruction: { parts: [{ text: system }] },
    contents: geminiContents(messages),
    tools: [{ functionDeclarations: tools.map(geminiTool) }],
    generationConfig: { maxOutputTokens: maxTokens, ...(spec?.thinking ? { thinkingConfig: { thinkingLevel: spec.thinking } } : {}) },
  }, apiKey);
  const cand = j.candidates?.[0] ?? {};
  const parts = cand.content?.parts ?? [];
  let n = 0;
  const toolCalls = parts.filter(p => p.functionCall).map(p => ({ id: `${p.functionCall.name}#${n++}`, name: p.functionCall.name, input: p.functionCall.args ?? {} }));
  const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('\n');
  const u = j.usageMetadata ?? {};
  // output = visible output + thinking, as the provider bills it (the same basis as the other providers' output counts)
  const usage = { input: u.promptTokenCount ?? 0, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
  if (!parts.length && j.promptFeedback?.blockReason) throw new Error(`model API refused the request: ${j.promptFeedback.blockReason}`);
  return { text, toolCalls, usage, stop: cand.finishReason ?? 'unknown', assistant: { role: 'assistant', raw: { role: 'model', parts } } };
}
