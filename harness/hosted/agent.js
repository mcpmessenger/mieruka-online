/**
 * agent.js — the hosted task agent: a model drives one stack through the six canonical verbs.
 *
 * The agent decides nothing about success. When it calls `finish` (or stops), the run ends and an
 * independent verifier (verify-task.js) compares the final page state, read from the browser itself
 * (page-state.js), with the visitor's expected end-state. The agent's own claim is recorded beside
 * the verdict, never used for it.
 *
 * Caps (any one stops the run, recorded as stopped with the cap named):
 *   tokens     served tokens (the Mieruka count) + model tokens (input + output), each against the cap
 *   wall clock elapsed time since the run started
 *   turns      model calls (a retried call counts each attempt)
 * Provider retry (amendment 2026-12-06): a model call answered 429 or 503 is retried up to 4 times, 15 / 30 / 60 / 120 s
 * apart, same model, only while the wait and the next attempt stay inside the wall-clock and turn caps; each retry is
 * recorded (retries). A run that ends on a provider error is marked providerError (no verdict, providers.js).
 * Tool results longer than MAX_RESULT_CHARS are cut before they reach the model (disclosed on the
 * receipt); the served-token count always covers the full response the stack returned.
 */
import { callModel, withProviderRetry, isProviderErrorText, errorClass, recordedError } from './providers.js';
import { countTokens } from '../counter.js';

export const MAX_RESULT_CHARS = 40_000;

export const TOOLS = [
  { name: 'navigate', description: 'Go to a URL (http or https) on the task site.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'read', description: 'Read the current page (the stack\'s page representation).', parameters: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click the element whose visible text or accessible name contains `target`.', parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] } },
  { name: 'type', description: 'Type text into the form field named by its visible label.', parameters: { type: 'object', properties: { field: { type: 'string' }, text: { type: 'string' } }, required: ['field', 'text'] } },
  { name: 'submit', description: 'Press the form\'s submit button.', parameters: { type: 'object', properties: {} } },
  { name: 'finish', description: 'Stop: the goal is done, or cannot be done. Say which, briefly.', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
];

export function systemPrompt(goal, startUrl) {
  return [
    'You operate a web browser through tools only. You cannot see the screen; read the page with `read`.',
    `Start page: ${startUrl}`,
    `Goal: ${goal}`,
    'Use the fewest tool calls you can. Address elements by their visible text or label.',
    'When the goal is done, or you are sure it cannot be done, call `finish` with one sentence.',
  ].join('\n');
}

export class CapReached extends Error {
  constructor(name, detail) { super(`${name} reached: ${detail}`); this.name = 'CapReached'; this.cap = name; }
}

/**
 * @param {{ session: object, counter: object, provider: string, model: string, apiKey: string, goal: string, startUrl: string,
 *           caps: { tokens: number, wallClockMs: number, maxTurns: number }, callModelImpl?: Function, now?: () => number }} p
 * @returns {Promise<{ stoppedBy: string|null, agentClaim: string|null, turns: number, modelUsage: { input: number, output: number }, steps: object[], error: string|null }>}
 */
export async function runTaskAgent({ session, counter, provider, model, apiKey, goal, startUrl, caps, callModelImpl = callModel, now = Date.now, sleep }) {
  const t0 = now();
  const usage = { input: 0, output: 0 };
  const steps = [];
  const retries = [];
  let providerFailure = null;
  let turns = 0, calls = 0, agentClaim = null, stoppedBy = null, error = null;
  const check = () => {
    const served = counter.getTotals().tokensTotal;
    const modelTokens = usage.input + usage.output;
    if (served > caps.tokens) throw new CapReached(`token cap (${caps.tokens.toLocaleString('en-US')} tokens)`, `${served} served tokens`);
    if (modelTokens > caps.tokens) throw new CapReached(`token cap (${caps.tokens.toLocaleString('en-US')} tokens)`, `${modelTokens} model tokens`);
    if (now() - t0 > caps.wallClockMs) throw new CapReached(`wall-clock cap (${Math.round(caps.wallClockMs / 60000)} min)`, `${now() - t0} ms`);
    if (turns >= caps.maxTurns) throw new CapReached(`turn cap (${caps.maxTurns} model calls)`, `${turns} turns`);
  };
  const clip = s => (s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n[... ${s.length - MAX_RESULT_CHARS} more characters not shown]` : s);

  const messages = [];
  try {
    // Every stack starts the same way: the harness navigates, then reads, and the model gets the read.
    // Both are served tokens (counted). Some stacks need a read before acting (Glazyr's type).
    await session.navigate(startUrl);
    steps.push({ tool: 'navigate', by: 'harness', args: { url: startUrl } });
    const first = await session.read();
    steps.push({ tool: 'read', by: 'harness', args: {} });
    messages.push({ role: 'user', content: `The browser is on the start page. Its current content:\n\n${clip(String(first ?? ''))}` });
    for (;;) {
      calls += 1;
      const call = calls;
      let r;
      try {
        r = await withProviderRetry(async () => {
          check();   // every attempt, a retry included, is inside the caps
          turns += 1;
          return callModelImpl({ provider, model, apiKey, system: systemPrompt(goal, startUrl), messages, tools: TOOLS });
        }, {
          canRetry: delayMs => now() - t0 + delayMs < caps.wallClockMs && turns < caps.maxTurns,
          record: x => { retries.push(Object.assign(x, { call })); },   // the same object: its outcome is filled in later
          now,
          ...(sleep ? { sleep } : {}),
        });
      } catch (e) {
        // amendment v2 forensics: the call that ended the run on a provider error, what it carried, when, and its retries
        if (!(e instanceof CapReached) && isProviderErrorText(e?.message)) {
          const payload = [systemPrompt(goal, startUrl), ...messages.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.raw ?? m.content ?? '')))].join('\n');
          providerFailure = { source: 'agent', call, errorClass: errorClass(e), error: recordedError(e.message), payloadTokens: countTokens(payload), payloadChars: payload.length,
            elapsedMs: now() - t0, attempts: retries.filter(x => x.call === call).length + 1, retries: retries.filter(x => x.call === call) };
        }
        throw e;
      }
      usage.input += r.usage.input; usage.output += r.usage.output;
      messages.push(r.assistant);
      check();
      if (!r.toolCalls.length) { agentClaim = r.text || `(stopped: ${r.stop})`; break; }
      let finished = false;
      for (const call of r.toolCalls) {
        if (call.name === 'finish') { agentClaim = String(call.input.summary ?? ''); finished = true; messages.push({ role: 'tool', id: call.id, content: 'ok' }); continue; }
        let content, isError = false;
        try {
          const a = call.input ?? {};
          if (call.name === 'navigate') content = await session.navigate(String(a.url ?? ''));
          else if (call.name === 'read') content = await session.read();
          else if (call.name === 'click') content = await session.click(String(a.target ?? ''));
          else if (call.name === 'type') content = await session.type(String(a.field ?? ''), String(a.text ?? ''));
          else if (call.name === 'submit') content = await session.submit();
          else { content = `unknown tool ${call.name}`; isError = true; }
        } catch (e) {
          if (e instanceof CapReached || e?.name === 'TokenCapError' || e?.name === 'ProviderError') throw e;
          content = `the ${call.name} failed: ${e.message}`; isError = true;
        }
        steps.push({ tool: call.name, args: call.name === 'type' ? { field: call.input?.field, text: `(${String(call.input?.text ?? '').length} characters)` } : call.input, isError });
        messages.push({ role: 'tool', id: call.id, content: clip(String(content ?? '')), isError });
        check();
      }
      if (finished) break;
    }
  } catch (e) {
    if (e instanceof CapReached) stoppedBy = e.cap;
    else if (e?.name === 'TokenCapError') stoppedBy = `token cap (${caps.tokens.toLocaleString('en-US')} tokens)`;
    else error = e.message;
  }
  return { stoppedBy, agentClaim, turns, modelUsage: usage, steps, error, retries, providerError: !stoppedBy && isProviderErrorText(error), providerFailure: !stoppedBy && isProviderErrorText(error) ? providerFailure : null };
}
