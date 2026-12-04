/**
 * browser-use.js — the Browser Use stack for hosted tasks: runs harness/hosted/browser_use_adapter.py (the
 * browser-use 1.0.9 Agent on a local Chromium) and turns its transcript into the harness's records.
 *
 * Accounting, the same units as every stack:
 *   served tokens  each tool call the agent made (its `python` cells and finish calls): tokensIn = cl100k(tool +
 *                  ' ' + arguments), tokensOut = cl100k(the text the tool returned), counted here by the harness
 *                  counter; screenshots in tool results are recorded as a count and a size, never as tokens
 *   model tokens   the provider's usage for each model call, from the run transcript, summed
 * Caps: the adapter's wrapper model checks model and served tokens against caps.tokens and the call count against
 * caps.maxTurns before every model request; run(timeout) bounds the time. The adapter names the cap that stopped a
 * run; Browser Use itself labels a step-capped run "completed", and nothing here passes that label on.
 * The key goes to the adapter on stdin with the job (never an environment variable or a file) and is never returned.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

export const STACK_ID = 'browser-use';
export const SERVED_DISCLOSURE = 'Browser Use\u2019s model writes code and reads what the code prints \u2014 its served tokens are printed output, not a page representation.';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ADAPTER = path.join(HERE, 'browser_use_adapter.py');
export const BU_ENV = { ANONYMIZED_TELEMETRY: 'false', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };

/** Run the adapter once. Resolves its JSON output (no key in it), or throws with the reason it produced none. */
export function runAdapter(payload, { python = process.env.MIERUKA_BU_PYTHON ?? '/opt/mieruka/bu/bin/python', cwd = process.env.MIERUKA_BU_DIR ?? '/opt/mieruka/bu-run', timeoutMs, spawnImpl = spawn } = {}) {
  const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mieruka-bu-')), 'out.json');
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? os.homedir(), LANG: 'C.UTF-8', ...BU_ENV,
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}) };   // no key here, ever
    const child = spawnImpl(python, [ADAPTER, outFile], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', d => { stderr += d; if (stderr.length > 20_000) stderr = stderr.slice(-20_000); });
    child.stdout?.on('data', () => {});
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); reject(new Error(`the Browser Use adapter could not start: ${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      let doc = null;
      try { doc = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { doc = null; }
      fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
      if (doc) return resolve({ ...doc, stderrTail: stderr.slice(-2000) });
      reject(new Error(`the Browser Use adapter produced no result (exit ${code}): ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 600)}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * Turn the adapter's output into the run's records: served actions on `served` (the harness counter), the agent
 * summary in the shape runTaskAgent returns, the page state for the verifier, and the stack's own facts.
 */
export function recordBrowserUse(doc, served, caps) {
  let counterStop = null;
  for (const t of doc.toolCalls ?? []) {
    try { served.recordCdp(`${t.tool} ${t.args ?? ''}`, String(t.text ?? ''), t.tool, Date.now() - Math.max(0, Number(t.durationMs) || 0)); }
    catch (e) { if (e?.name === 'TokenCapError') { counterStop = `token cap (${caps.tokens.toLocaleString('en-US')} tokens)`; break; } throw e; }
  }
  const calls = doc.modelCalls ?? [];
  const modelUsage = { input: calls.reduce((a, c) => a + (c.input || 0), 0), output: calls.reduce((a, c) => a + (c.output || 0), 0) };
  const stoppedBy = doc.stoppedBy ?? counterStop ?? null;
  // an error that a cap caused is the cap's stop, not a run error
  const error = stoppedBy ? null : doc.status === 'error' ? String(doc.error ?? 'the Browser Use run ended with an error') : null;
  const agent = { stoppedBy, turns: calls.length, modelUsage, agentClaim: doc.claim || null, steps: (doc.toolCalls ?? []).map(t => ({ tool: t.tool, isError: /\nError: |^Error: /.test(String(t.text ?? '')) })), error };
  const screenshots = { count: (doc.toolCalls ?? []).reduce((a, t) => a + (t.images || 0), 0), bytes: (doc.toolCalls ?? []).reduce((a, t) => a + (t.imageBytes || 0), 0) };
  const facts = { adapter: 'harness/hosted/browser_use_adapter.py', browserUseVersion: doc.browserUse ?? null, status: doc.status ?? null, agentReportedSuccess: doc.agentSuccess ?? null,
    modelCalls: calls.map(c => ({ input: c.input || 0, output: c.output || 0 })), screenshots, servedDisclosure: SERVED_DISCLOSURE, capChecks: (doc.capChecks ?? []).slice(-5) };
  return { agent, pageState: doc.pageState ?? null, pageStateError: doc.pageStateError ?? null, facts };
}

/** One Browser Use run: the adapter, then the records. */
export async function runBrowserUse({ job, apiKey, served, chromiumPath = process.env.CDP_CHROME_PATH, run = runAdapter }) {
  const doc = await run({ url: job.url, goal: job.goal, provider: job.provider, model: job.model, caps: job.caps, chromiumPath, apiKey }, { timeoutMs: job.caps.wallClockMs + 60_000 });
  return recordBrowserUse(doc, served, job.caps);
}
