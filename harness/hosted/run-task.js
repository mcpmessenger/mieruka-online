/**
 * run-task.js — one visitor task on one built-in stack, on the runner box (as the runner user).
 *
 *   node harness/hosted/run-task.js <job.json> <out.json>     (the model API key arrives on stdin)
 *
 * job.json: { jobId, stack: "playwright"|"glazyr"|"axtree"|"cdp"|"browser-use", url, goal, expected: { text?, url? },
 *             provider, model, caps: { tokens, wallClockMs, maxTurns } }   (no key)
 * The key is read from stdin into memory, used for the model calls, and never written anywhere:
 * every string this process writes passes through redact().
 */
import fs from 'fs';
import { createCounter, freeEncoder } from '../counter.js';
import { getPresets } from '../registry/presets.js';
import { connectStack } from '../registry/connect.js';
import { createVerbSession } from '../registry/verbs.js';
import { runTaskAgent, MAX_RESULT_CHARS } from './agent.js';
import { verifyEndState } from './verify-task.js';
import { verifySuiteTask, SUITE_ID, SUITE_DATE, TASKS as SUITE_TASKS } from './agent-suite.js';
import { redact, isProviderErrorText, NO_VERDICT, NO_VERDICT_LABEL, RETRY_DELAYS_MS, RETRY_CLASSES, REQUEST_TIMEOUT_MS } from './providers.js';
import { VERIFY_METHOD, VERIFY_METHOD_ID, readGlazyrPageState, readPlaywrightPageState, readPuppeteerPageState } from './page-state.js';

export const TASK_STACKS = ['playwright', 'glazyr', 'axtree', 'cdp', 'browser-use', 'stagehand'];
// MCP connect, including the server's initialize answer (Playwright MCP's first start on a fresh box is slow)
export const CONNECT_TIMEOUT_MS = 180_000;

/** A counter the session records into, switchable to a second counter for the verification read. */
export function switchableCounter(main) {
  let target = main;
  return {
    recordMcp: (...a) => target.recordMcp(...a),
    recordCdp: (...a) => target.recordCdp(...a),
    getActions: () => target.getActions(),
    getTotals: () => target.getTotals(),
    use(c) { target = c; },
  };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** The line the supervisor watches for to mark the job "verifying" (the agent has stopped; the verifier reads the page). */
export const PHASE_VERIFYING = 'MIERUKA-PHASE verifying';

export async function runTask(job, apiKey, opts = {}) {
  const { onPhase } = opts;
  const startedMs = Date.now();
  const served = createCounter({ cap: job.caps.tokens * 2 });   // hard backstop; the agent stops at caps.tokens first
  const verification = createCounter({ cap: null });
  const sw = switchableCounter(served);
  let agent = null, pageState = null, pageStateError = null, setupError = null, browserUse = null, stagehand = null;

  // readPageState: the verifier's read of the final page from the browser itself (page-state/v2), not the run's tokens
  const drive = async (session, readPageState) => {
    agent = await runTaskAgent({ session, counter: sw, provider: job.provider, model: job.model, apiKey, goal: job.goal, startUrl: job.url, caps: job.caps,
      ...(opts.callModelImpl ? { callModelImpl: opts.callModelImpl } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}), ...(opts.now ? { now: opts.now } : {}) });   // tests only
    sw.use(verification);
    try { onPhase?.('verifying'); } catch { /* status reporting never affects the run */ }
    try { pageState = await readPageState(); } catch (e) { pageStateError = e.message; }
    sw.use(served);
  };

  try {
    if (!TASK_STACKS.includes(job.stack)) throw new Error(`stack ${job.stack} is not available for tasks (available: ${TASK_STACKS.join(', ')})`);
    if (job.stack === 'browser-use') {
      // Browser Use runs its own agent loop (browser-use 1.0.9 on the box); the adapter reads the final page itself
      const { runBrowserUse } = await import('./browser-use.js');
      const r = await (opts.runBrowserUse ?? runBrowserUse)({ job, apiKey, served });
      agent = r.agent; pageState = r.pageState; pageStateError = r.pageStateError; browserUse = r.facts;
      try { onPhase?.('verifying'); } catch { /* status reporting never affects the run */ }
    } else if (job.stack === 'stagehand') {
      // Stagehand: its snapshot is the agent's page representation; act() picks elements with its own model calls
      const { runStagehandSession } = await import('./stagehand.js');
      stagehand = await (opts.runStagehandSession ?? runStagehandSession)({ job, apiKey, counter: sw, run: (session, { readPageState }) => drive(session, readPageState) });
    } else if (job.stack === 'cdp') {
      // raw CDP: the full DOM on every read (harness/adapters/cdp.js's representation), no MCP layer
      const { runCdpSession } = await import('./cdp-session.js');
      await (opts.runCdpSession ?? runCdpSession)({ counter: sw, run: (session, { page }) => drive(session, () => readPuppeteerPageState(page)) });
    } else if (job.stack === 'axtree') {
      const { runAxtreeSession } = await import('../adapters/axtree.js');
      await runAxtreeSession({ counter: sw, run: (session, { page }) => drive(session, () => readPuppeteerPageState(page)) });
    } else {
      const stack = getPresets().find(p => p.id === job.stack);
      const client = await connectStack(stack, { connectTimeoutMs: CONNECT_TIMEOUT_MS, callTimeoutMs: 120_000 });
      const readPageState = job.stack === 'playwright' ? () => readPlaywrightPageState(client, verification) : () => readGlazyrPageState();
      try { await drive(createVerbSession({ stack, client, counter: sw }), readPageState); } finally { await client.close().catch(() => {}); }
    }
  } catch (e) { setupError = e.message; }

  // an agent-suite job (agent-suite.js) is verified by its task's own verifier; any other job by the end-state check
  const suiteTask = job.suiteTask && SUITE_TASKS[job.suiteTask] ? job.suiteTask : null;
  const verdict = suiteTask && !setupError ? await verifySuiteTask({ task: suiteTask, pageState, answer: agent?.agentClaim ?? null, fetchImpl: opts.fetchImpl })
    : pageState ? verifyEndState({ pageState, expected: job.expected })
    : { verdict: 'FAIL', reason: setupError ? `the run did not complete: ${setupError}` : `the final page state could not be read from the browser${pageStateError ? `: ${pageStateError}` : ''}`, evidence: { finalUrl: null, checks: [] } };
  // model tokens: the agent's calls plus Stagehand's act() calls
  if (stagehand && agent) agent.modelUsage = { input: (agent.modelUsage?.input ?? 0) + stagehand.actModelUsage.input, output: (agent.modelUsage?.output ?? 0) + stagehand.actModelUsage.output };
  const stoppedBy = agent?.stoppedBy ?? null;
  // amendment 2026-12-06: a run that ended on a provider error has no verdict (not a FAIL)
  const providerError = !stoppedBy && isProviderErrorText(agent?.error);
  const { tokensIn, tokensOut, tokensTotal } = served.getTotals();
  const result = {
    runId: job.jobId, scenarioId: 'task', stack: job.stack, model: job.model,
    tokensIn, tokensOut, tokensTotal, actions: served.getActions(),
    success: verdict.verdict === 'PASS' && !stoppedBy && !setupError && !agent?.error,
    latencyMs: Date.now() - startedMs,
  };
  const out = {
    result,
    task: { url: job.url, goal: job.goal, expected: job.expected },
    agent: { provider: job.provider, model: job.model, turns: agent?.turns ?? 0, modelUsage: agent?.modelUsage ?? { input: 0, output: 0 }, claim: agent?.agentClaim ?? null, steps: agent?.steps ?? [], error: agent?.error ?? setupError ?? null, resultCharLimit: MAX_RESULT_CHARS,
      retries: [...(agent?.retries ?? []), ...(stagehand?.actRetries ?? [])],
      retryPolicy: { classes: RETRY_CLASSES, delaysMs: RETRY_DELAYS_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS, amendments: ['2026-12-06', '2026-12-08'] },
      ...(providerError ? { providerFailure: agent?.providerFailure ?? (stagehand?.providerFailure ? { ...stagehand.providerFailure, elapsedMs: stagehand.providerFailure.atMs - startedMs } : null) } : {}) },
    ...(providerError ? { classification: NO_VERDICT, classificationLabel: NO_VERDICT_LABEL } : {}),
    verifier: { ...verdict, methodId: VERIFY_METHOD_ID, method: VERIFY_METHOD,
      ...(suiteTask ? { methodId: SUITE_TASKS[suiteTask].verifier, method: `agent-suite verifier ${SUITE_TASKS[suiteTask].verifier} (docs/agent-suite/2026-12-08-agent-suite-v1.md); the page state is read from the browser itself (page-state/v2)` } : {}), verificationReadTokens: verification.getTotals().tokensTotal, ...(pageStateError ? { pageStateError } : {}) },
    stoppedBy,
    ...(browserUse ? { browserUse } : {}),
    ...(stagehand ? { stagehand } : {}),
    ...(suiteTask ? { suite: { id: SUITE_ID, defined: SUITE_DATE, task: suiteTask, name: SUITE_TASKS[suiteTask].name, scenarioOf: SUITE_TASKS[suiteTask].scenarioOf, verifier: SUITE_TASKS[suiteTask].verifier } } : {}),
  };
  return JSON.parse(redact(JSON.stringify(out), apiKey));
}

if (process.argv[1] && process.argv[1].endsWith('run-task.js')) {
  const [jobFile, outFile] = process.argv.slice(2);
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const key = await readStdin();
  let out;
  try { out = await runTask(job, key, { onPhase: p => { if (p === 'verifying') process.stdout.write(`${PHASE_VERIFYING}\n`); } }); }
  catch (e) { out = { error: redact(e.message, key) }; }
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  freeEncoder();
  process.exit(0);
}
