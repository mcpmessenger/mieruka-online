/**
 * supervisor.mjs — the runner box's one job. Runs as root at boot (systemd), then powers the box off;
 * the instance's shutdown behaviour is "terminate", so the box is destroyed. One run per box.
 *
 *   1. read the box config (written by cloud-init from the launch template's user-data; no secrets)
 *   2. receive ONE job from the queue (none within ~60 s: power off)
 *   3. resolve the job's allowed hosts, refuse non-public answers, install the egress ruleset
 *   4. run the job as the unprivileged `runner` user, under the job's wall-clock cap
 *   5. upload the record (receipt, results, versions, egress, box) and the log; delete the message
 *
 * Job kinds in this version:
 *   smoke    egress self-test (allowed host reachable; anything else, DNS and metadata refused)
 *   edition  one fresh-edition run: { scenarioId, engine: "legacy" (glazyr+playwright+cdp) | "axtree" }
 *   task     a visitor task on one built-in stack: { stack, url, goal, expected, provider, model,
 *            keyCiphertext } — the model key is decrypted with KMS (bound to this job id) into memory,
 *            piped to the task runner on stdin, and never written to disk, a log or a record.
 */
import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { KMSClient, DecryptCommand } from '@aws-sdk/client-kms';
import { egressRuleset, hostsLines } from './egress.js';

const APP = '/opt/mieruka/app';
const CONFIG_FILE = '/etc/mieruka/box.json';
const MANIFEST = JSON.parse(fs.readFileSync('/opt/mieruka/manifest.json', 'utf8'));
const S3_RANGES = JSON.parse(fs.readFileSync('/opt/mieruka/s3-ranges.json', 'utf8'));
export const DISCLOSURE = 'Hosted runs load first-party resources only; cross-host subresources are blocked by egress policy.';
const EDITION_HOSTS = { s1: ['httpbin.org'], s2: ['en.wikipedia.org'], s3: ['httpbin.org'], s4: ['en.wikipedia.org'] };
const CAPS = {
  smoke:   { wallClockMs: 3 * 60_000 },
  'bu-smoke': { wallClockMs: 5 * 60_000 },
  edition: { wallClockMs: 15 * 60_000, tokens: 5_000_000 },   // operator ceiling (raw CDP S2 alone is ~3.6M)
  task:    { wallClockMs: 10 * 60_000, tokens: 200_000, maxTurns: 40 },   // visitor caps
};

const logLines = [];
const log = (...a) => { const l = `[${new Date().toISOString()}] ${a.join(' ')}`; logLines.push(l); console.log(l); };
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();

async function imds(p) {
  const token = await (await fetch('http://169.254.169.254/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '300' } })).text();
  return (await fetch(`http://169.254.169.254/latest/${p}`, { headers: { 'X-aws-ec2-metadata-token': token } })).text();
}

function runnerIds() {
  const uid = Number(sh('id', ['-u', 'runner'])), gid = Number(sh('id', ['-g', 'runner']));
  if (!(uid > 0 && gid > 0)) throw new Error('runner user missing');
  return { uid, gid };
}

const PUBLIC = ip => {
  // the box re-checks what the names resolve to now; same rules as the intake (harness/hosted/targets.js)
  return import(`${APP}/harness/hosted/targets.js`).then(m => m.refusedAddressReason(ip));
};

async function resolveAllowed(hosts) {
  const { lookup } = await import('dns/promises');
  const out = [];
  for (const host of hosts) {
    const addrs = (await lookup(host, { all: true, family: 4 })).map(a => a.address);
    for (const ip of addrs) { const why = await PUBLIC(ip); if (why) throw Object.assign(new Error(`${host} resolves to ${why}`), { refused: true }); }
    out.push({ host, addresses: addrs });
  }
  return out;
}

function installEgress(allow, cfg) {
  const { uid } = runnerIds();
  const rules = egressRuleset({ runnerUid: uid, allow, vpcCidr: cfg.vpcCidr, s3Cidrs: S3_RANGES });
  fs.writeFileSync('/run/mieruka-egress.nft', rules);
  sh('nft', ['-f', '/run/mieruka-egress.nft']);
  const hosts = fs.readFileSync('/etc/hosts', 'utf8').split('\n').filter(l => !l.includes('# mieruka')).join('\n');
  fs.writeFileSync('/etc/hosts', `${hosts.trimEnd()}\n${hostsLines(allow).trimEnd().split('\n').map(l => `${l} # mieruka`).join('\n')}\n`);
  log('egress installed for uid', uid, 'allowed:', allow.map(a => `${a.host}=${a.addresses.join('|')}`).join(' '));
  return { policy: 'runner user: TCP 80/443 to the allowed hosts only; no DNS; AWS services via VPC endpoints', allowedHosts: allow.map(a => a.host), allowedAddresses: allow };
}

/** Run a command as the runner user under a wall-clock cap. Resolves { code, stdout, stderr, killedBy }. */
/** Set in main(): rewrites jobs/<id>.json with a new in-flight status (e.g. "verifying"). */
let setJobStatus = async () => {};

function runAsRunner(args, { timeoutMs, env = {}, input = null, onStdout = null, cwd = APP }) {
  const { uid, gid } = runnerIds();
  return new Promise(resolve => {
    const child = spawn(args[0], args.slice(1), {
      cwd, uid, gid,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/runner', LANG: 'C.UTF-8',
        MIERUKA_GLAZYR_MODE: 'native', MIERUKA_GLAZYR_INSTALL: '/opt/mieruka/glazyr', MIERUKA_GLAZYR_HOME: '/var/lib/mieruka/glazyr-home',
        PLAYWRIGHT_BROWSERS_PATH: '/opt/mieruka/ms-playwright', CDP_CHROME_PATH: MANIFEST.chromiumPath, TIKTOKEN_CACHE_DIR: '/opt/mieruka/bu/tiktoken',
        npm_config_offline: 'true', npm_config_update_notifier: 'false', NO_UPDATE_NOTIFIER: '1',
        ...env,
      },
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: true,          // own process group, so a cap kills the whole tree (browsers, MCP servers)
    });
    if (input) { child.stdin.end(input); }
    let stdout = '', stderr = '', killedBy = null;
    child.stdout.on('data', d => { stdout += d; process.stdout.write(d); try { onStdout?.(stdout); } catch { /* never affects the run */ } });
    child.stderr.on('data', d => { stderr += d; process.stderr.write(d); });
    const timer = setTimeout(() => { killedBy = `wall-clock cap (${Math.round(timeoutMs / 60000)} min)`; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, timeoutMs);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, killedBy }); });
  });
}

// ── job kinds ────────────────────────────────────────────────────────────────

async function jobSmoke(job, cfg) {
  const allow = await resolveAllowed([job.allowedHost ?? 'example.com']);
  const egress = installEgress(allow, cfg);
  const probe = async (label, args) => {
    const r = await runAsRunner(args, { timeoutMs: 20_000 });
    return { label, exit: r.code, out: (r.stdout || r.stderr).trim().slice(0, 120) };
  };
  const curl = url => ['curl', '-s', '-m', '8', '-o', '/dev/null', '-w', '%{http_code}', url];
  const checks = [
    await probe(`allowed host https://${allow[0].host}/`, curl(`https://${allow[0].host}/`)),
    await probe('other public host https://www.google.com/', curl('https://www.google.com/')),
    await probe('metadata http://169.254.169.254/', curl('http://169.254.169.254/latest/meta-data/')),
    await probe('DNS lookup of github.com', ['getent', 'hosts', 'github.com']),
    await probe('VPC resolver 10.42.0.2:53', ['bash', '-c', 'exec 3<>/dev/tcp/10.42.0.2/53 && echo open']),
  ];
  const expect = [c => c.out === '200', c => c.out !== '200', c => c.out !== '200', c => c.exit !== 0, c => c.exit !== 0];
  const results = checks.map((c, i) => ({ ...c, asExpected: expect[i](c) }));
  return { status: results.every(r => r.asExpected) ? 'done' : 'failed', egress, smoke: results };
}

export const LEGACY_STACKS = ['glazyr', 'playwright', 'cdp'];
export const EDITION_CONNECT_TIMEOUT_MS = 180_000;

/** The harness's own "Harness error: ..." line (harness/index.js), from stdout or stderr. */
export function harnessError(stdout, stderr) {
  const m = `${stderr ?? ''}\n${stdout ?? ''}`.match(/Harness error: ([^\n]+)/);
  return m ? `harness error: ${m[1].trim().slice(0, 500)}` : null;
}

async function jobEdition(job, cfg) {
  const scenarioId = job.scenarioId;
  if (!EDITION_HOSTS[scenarioId]) throw new Error(`unknown scenario ${scenarioId}`);
  if (job.engine === 'axtree' && !['s1', 's4'].includes(scenarioId)) throw new Error('the AX baseline covers S1 and S4 only');
  const allow = await resolveAllowed(EDITION_HOSTS[scenarioId]);
  const egress = installEgress(allow, cfg);
  const cap = CAPS.edition;
  // the token ceiling, and a start-up allowance for MCP servers on a fresh box (the SDK default is 60 s)
  const tokenEnv = { MIERUKA_TOKEN_CAP: String(cap.tokens), MIERUKA_MCP_CONNECT_TIMEOUT_MS: String(EDITION_CONNECT_TIMEOUT_MS) };
  if (job.engine !== 'axtree' && job.stack !== undefined && !LEGACY_STACKS.includes(job.stack)) throw new Error(`unknown stack ${job.stack} (one of ${LEGACY_STACKS.join(', ')})`);
  let receipt, results, runId, stderr = '', killedBy = null, runError = null;
  if (job.engine === 'axtree') {
    const out = `/tmp/mieruka-${job.jobId}.json`;
    fs.writeFileSync(out, ''); fs.chownSync(out, runnerIds().uid, runnerIds().gid);
    const r = await runAsRunner(['node', 'harness/registry-run.js', '--stack', 'axtree', '--scenario', scenarioId, '--receipt', job.jobId, '--out', out, '--timeout-ms', String(cap.wallClockMs - 30_000)], { timeoutMs: cap.wallClockMs, env: tokenEnv });
    stderr = r.stderr; killedBy = r.killedBy;
    let doc = {};
    try { doc = JSON.parse(fs.readFileSync(out, 'utf8') || '{}'); } catch (e) { runError = `the AX run's output could not be read: ${e.message}`; }
    receipt = doc.receipt ?? null; results = doc.results ?? []; runId = doc.runId ?? job.jobId;
    if (!receipt && !killedBy) runError ??= doc.error ?? 'the AX run produced no receipt';
  } else {
    // one stack per box (--stacks): a stack that fails cannot take another stack's finished result with it
    const stackArgs = job.stack ? ['--stacks', job.stack] : [];
    const r = await runAsRunner(['node', 'harness/index.js', '--scenario', scenarioId, ...stackArgs], { timeoutMs: cap.wallClockMs, env: tokenEnv });
    stderr = r.stderr; killedBy = r.killedBy;
    runId = (r.stdout.match(/RUN_ID=(\S+)/) || [])[1];
    if (r.code !== 0 && !killedBy) runError = harnessError(r.stdout, r.stderr) ?? `the harness exited with code ${r.code}`;
    if (runId && !killedBy) {
      try {
        const { loadResults, computeReceipt, loadConfig } = await import(`${APP}/harness/reporter.js`);
        results = loadResults(runId);
        // one stack per box: reporter's computeReceipt needs all three stacks, so a single-stack run
        // gets the registry's receipt (the one hosted tasks use), same token and success fields
        if (job.stack) {
          const { computeReceiptFor } = await import(`${APP}/harness/registry/receipt.js`);
          receipt = computeReceiptFor(results, loadConfig());
        } else receipt = computeReceipt(results, loadConfig());
      } catch (e) { runError = runError ? `${runError} (then: ${e.message})` : e.message; }
    }
  }
  if (!killedBy && /TokenCapError|token cap reached/.test(stderr)) killedBy = `token cap (${cap.tokens.toLocaleString('en-US')} tokens)`;
  const status = killedBy ? 'stopped' : receipt ? 'done' : 'failed';
  // the harness's error output is kept on the record whether or not a receipt was produced
  return { status, stoppedBy: killedBy, runId, receipt, results: (results ?? []).map(({ _scenarioContext, ...r }) => r), egress, ...(runError ? { error: runError } : {}), stderrTail: stderr.slice(-4000) };
}

/** Destinations the egress rules refused for the runner user during this run (from the kernel log). */
function egressRefusals() {
  let lines = [];
  try { lines = sh('journalctl', ['-k', '--no-pager', '-o', 'cat']).split('\n').filter(l => l.includes('mieruka-reject')); } catch { return { error: 'kernel log unavailable' }; }
  const seen = new Map();
  for (const l of lines) {
    const dst = (l.match(/DST=(\S+)/) || [])[1], proto = (l.match(/PROTO=(\S+)/) || [])[1], port = (l.match(/DPT=(\d+)/) || [])[1];
    const k = `${proto ?? '?'} ${dst ?? '?'}:${port ?? '-'}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  return { count: lines.length, destinations: [...seen].map(([d, n]) => ({ destination: d, times: n })).slice(0, 40) };
}

// ── the Browser Use stack ────────────────────────────────────────────────────────────────────────────────────
export const BU_DIR = '/opt/mieruka/bu-run';                       // holds an empty .env: browser-use loads the first .env upward
export const BU_PYTHON = '/opt/mieruka/bu/bin/python';
export const BU_ENV = { ANONYMIZED_TELEMETRY: 'false', TIKTOKEN_CACHE_DIR: '/opt/mieruka/bu/tiktoken', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };

/** Box check for the Browser Use stack, no model key: imports, offline tokenizer, local browser to the target,
 *  the Agent reaching the model API through the egress rules (refused key expected), and every refusal logged. */
async function jobBuSmoke(job, cfg) {
  const { MODEL_API_HOSTS } = await import(`${APP}/harness/hosted/providers.js`);
  const target = job.url ?? 'https://books.toscrape.com/';
  const allow = await resolveAllowed([new URL(target).hostname, MODEL_API_HOSTS.google]);
  const egress = installEgress(allow, cfg);
  const { uid, gid } = runnerIds();
  const out = `/tmp/mieruka-bu-smoke-${job.jobId}.json`;
  fs.writeFileSync(out, ''); fs.chownSync(out, uid, gid);
  const spec = { url: target, chromiumPath: MANIFEST.chromiumPath, model: 'gemini-3.5-flash' };
  const r = await runAsRunner([BU_PYTHON, `${APP}/harness/hosted/browser_use_adapter.py`, '--smoke', out], { timeoutMs: CAPS['bu-smoke'].wallClockMs - 20_000, env: BU_ENV, input: Buffer.from(JSON.stringify(spec)), cwd: BU_DIR });
  let doc = {};
  try { doc = JSON.parse(fs.readFileSync(out, 'utf8') || '{}'); } catch { doc = {}; }
  fs.rmSync(out, { force: true });
  egress.refusedDuringRun = egressRefusals();
  const checks = doc.checks ?? [];
  return { status: checks.length && checks.every(c => c.ok) && !r.killedBy ? 'done' : 'failed', egress, buSmoke: checks, exitCode: r.code, stoppedBy: r.killedBy, stderrTail: r.stderr.slice(-3000) };
}

async function jobTask(job, cfg) {
  const { checkTarget } = await import(`${APP}/harness/hosted/targets.js`);
  const { MODEL_API_HOSTS, redact } = await import(`${APP}/harness/hosted/providers.js`);
  const cap = CAPS.task;
  let target;
  try { target = await checkTarget(job.url); }
  catch (e) { return { status: 'invalid', error: `refused on the box before the run: ${e.reason ?? e.message}` }; }
  const modelHost = MODEL_API_HOSTS[job.provider];
  if (!modelHost) throw new Error(`unknown provider ${job.provider}`);
  const allow = await resolveAllowed([...new Set([target.host, modelHost])]);
  const egress = installEgress(allow, cfg);

  // the key: KMS-decrypted into memory, bound to this job id by the encryption context
  const kms = new KMSClient({ region: cfg.region });
  const dec = await kms.send(new DecryptCommand({ CiphertextBlob: Buffer.from(job.keyCiphertext, 'base64'), EncryptionContext: { purpose: 'mieruka-visitor-key', jobId: job.jobId } }));
  const keyBuf = Buffer.from(dec.Plaintext);
  dec.Plaintext.fill(0);
  const key = keyBuf.toString('utf8');

  const { uid, gid } = runnerIds();
  const jobFile = `/tmp/mieruka-task-${job.jobId}.json`, outFile = `/tmp/mieruka-task-${job.jobId}.out.json`;
  const spec = { jobId: job.jobId, stack: job.stack, url: job.url, goal: job.goal, expected: job.expected, provider: job.provider, model: job.model, caps: { tokens: cap.tokens, wallClockMs: cap.wallClockMs, maxTurns: cap.maxTurns }, ...(typeof job.suiteTask === 'string' ? { suiteTask: job.suiteTask } : {}) };
  fs.writeFileSync(jobFile, JSON.stringify(spec)); fs.chownSync(jobFile, uid, gid);
  fs.writeFileSync(outFile, ''); fs.chownSync(outFile, uid, gid);
  // the task runner prints a phase line when the agent has stopped and the verifier reads the page
  let verifying = false;
  const onStdout = all => { if (!verifying && all.includes('MIERUKA-PHASE verifying')) { verifying = true; setJobStatus('verifying').catch(e => log('status update failed:', e.message)); } };
  const r = await runAsRunner(['node', 'harness/hosted/run-task.js', jobFile, outFile], { timeoutMs: cap.wallClockMs + 90_000, input: keyBuf, onStdout });
  keyBuf.fill(0);
  const refused = egressRefusals();
  log('egress refusals:', JSON.stringify(refused));
  egress.refusedDuringRun = refused;
  const doc = JSON.parse(redact(fs.readFileSync(outFile, 'utf8') || '{}', key));
  fs.rmSync(jobFile, { force: true }); fs.rmSync(outFile, { force: true });
  const stderrTail = redact(r.stderr, key).slice(-2000);
  if (!doc.result) return { status: r.killedBy ? 'stopped' : 'failed', stoppedBy: r.killedBy, error: doc.error ?? 'the task runner produced no result', egress, stderrTail };
  const { computeReceiptFor } = await import(`${APP}/harness/registry/receipt.js`);
  const { loadConfig } = await import(`${APP}/harness/reporter.js`);
  const config = loadConfig();
  const receipt = computeReceiptFor([doc.result], config);
  const stoppedBy = r.killedBy ?? doc.stoppedBy ?? null;
  return {
    status: stoppedBy ? 'stopped' : doc.agent?.error ? 'failed' : 'done', stoppedBy, runId: job.jobId, receipt, results: [doc.result],
    task: doc.task, agent: doc.agent, verifier: doc.verifier, ...(doc.browserUse ? { browserUse: doc.browserUse } : {}), ...(doc.stagehand ? { stagehand: doc.stagehand } : {}),
    ...(doc.classification ? { classification: doc.classification, classificationLabel: doc.classificationLabel } : {}),
    ...(doc.suite ? { suite: doc.suite } : {}), ...(['paid', 'free-1', 'free-2'].includes(job.keyLabel) ? { keyLabel: job.keyLabel } : {}), egress, stderrTail,
    costNote: config.modelRate?.[job.model] === undefined ? `estimatedCostUSD uses harness/config.json rates; none is configured for ${job.model}, so it reads 0` : null,
  };
}

/**
 * A box's disk is restored from its image snapshot lazily: the first read of each block is slow.
 * Read the browser, Playwright MCP, Glazyr and app files once at boot, before taking a job, so a
 * stack's start-up inside the job does not pay that first-read cost. Bounded; a timeout is logged.
 */
// In order: what every stack's start-up reads first, the Python stack last. Each directory is read with 8
// parallel readers (a restored volume hydrates faster in parallel), within one overall budget; a directory the
// budget does not reach is logged, never an error.
export const PREWARM_DIRS = ['/opt/mieruka/ms-playwright', '/var/lib/mieruka/glazyr-home', '/home/runner/.npm/_npx', '/opt/mieruka/glazyr', '/opt/mieruka/app', '/opt/mieruka/box', '/opt/mieruka/stagehand', '/opt/mieruka/bu'];
export const PREWARM_TIMEOUT_MS = 600_000;
export const PREWARM_READERS = 8;
function prewarm() {
  const t0 = Date.now();
  const done = [];
  for (const d of PREWARM_DIRS.filter(x => fs.existsSync(x))) {
    const left = PREWARM_TIMEOUT_MS - (Date.now() - t0);
    if (left <= 1000) { log('prewarm: budget used; not read:', d); continue; }
    const t1 = Date.now();
    try {
      // coreutils timeout signals the whole reader group, so no reader outlives the budget into the job
      execFileSync('timeout', ['-k', '5', `${Math.ceil(left / 1000)}s`, 'sh', '-c', `find "$1" -type f -print0 | xargs -0 -r -n 64 -P ${PREWARM_READERS} cat > /dev/null`, 'prewarm', d], { stdio: 'ignore' });
      done.push(`${d} ${Date.now() - t1} ms`);
    } catch (e) {
      log('prewarm:', d, 'stopped after', Date.now() - t1, 'ms:', e.status === 124 || e.status === 137 ? `budget ${PREWARM_TIMEOUT_MS} ms reached` : e.message);
    }
  }
  log('prewarm: read', done.join(', '), '| total', Date.now() - t0, 'ms');
}


/** jobs/<id>.json as written by the intake or the sweeper, or null (none, or unreadable). */
async function getJobRecord(s3, bucket, jobId) {
  try { return JSON.parse(await (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `jobs/${jobId}.json` }))).Body.transformToString()); }
  catch { return null; }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  for (let i = 0; i < 120 && !fs.existsSync(CONFIG_FILE); i++) await new Promise(r => setTimeout(r, 1000));
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const box = { instanceId: await imds('meta-data/instance-id'), instanceType: await imds('meta-data/instance-type'), az: await imds('meta-data/placement/availability-zone'), imageId: await imds('meta-data/ami-id') };
  log('box', JSON.stringify(box), 'image built', MANIFEST.builtAt, 'commit', MANIFEST.gitCommit);
  const sqs = new SQSClient({ region: cfg.region });
  const s3 = new S3Client({ region: cfg.region });
  const put = (Key, body, ContentType = 'application/json') => s3.send(new PutObjectCommand({ Bucket: cfg.bucket, Key, Body: body, ContentType }));

  prewarm();

  let msg = null;
  for (let i = 0; i < 3 && !msg; i++) {
    const r = await sqs.send(new ReceiveMessageCommand({ QueueUrl: cfg.queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 20, VisibilityTimeout: 1200 }));
    msg = r.Messages?.[0] ?? null;
  }
  if (!msg) { log('no job in the queue; powering off'); return; }
  const job = JSON.parse(msg.Body);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(job.jobId ?? '')) { log('malformed job id; dropping message'); await sqs.send(new DeleteMessageCommand({ QueueUrl: cfg.queueUrl, ReceiptHandle: msg.ReceiptHandle })); return; }
  // a job the sweeper failed for waiting past the queue timeout is not run late: its status page already says why
  const prior = await getJobRecord(s3, cfg.bucket, job.jobId);
  if (prior?.status === 'failed' && prior.expired) {
    log('job', job.jobId, 'was failed by the queue timeout before this box received it; not run');
    await sqs.send(new DeleteMessageCommand({ QueueUrl: cfg.queueUrl, ReceiptHandle: msg.ReceiptHandle }));
    await put(`logs/${job.jobId}/supervisor.log`, logLines.join('\n') + '\n', 'text/plain');
    return;
  }
  const startedAt = new Date().toISOString();
  log('job', job.jobId, 'kind', job.kind, job.scenarioId ?? '', job.engine ?? '');
  // in-flight status record: named fields only (never the message itself, which carries the key ciphertext)
  const inFlight = status => JSON.stringify({ jobId: job.jobId, kind: job.kind, status, stack: job.stack ?? null, scenarioId: job.scenarioId ?? null, engine: job.engine ?? null, edition: job.edition ?? null, startedAt, updatedAt: new Date().toISOString(), box });
  let pendingStatus = Promise.resolve();
  setJobStatus = status => (pendingStatus = put(`jobs/${job.jobId}.json`, inFlight(status)));
  await put(`jobs/${job.jobId}.json`, inFlight('running'));

  let outcome;
  const cap = CAPS[job.kind];
  try {
    if (!cap) throw new Error(`unknown job kind ${job.kind}`);
    outcome = job.kind === 'smoke' ? await jobSmoke(job, cfg) : job.kind === 'bu-smoke' ? await jobBuSmoke(job, cfg) : job.kind === 'task' ? await jobTask(job, cfg) : await jobEdition(job, cfg);
  } catch (e) {
    outcome = { status: e.refused ? 'invalid' : 'failed', error: e.message };
    log('job error:', e.message);
  }
  const record = {
    recordVersion: 1, jobId: job.jobId, kind: job.kind, edition: job.edition ?? null, scenarioId: job.scenarioId ?? (job.kind === 'task' ? 'task' : null), engine: job.engine ?? null, stack: job.stack ?? null,
    hosted: true, disclosure: DISCLOSURE, versions: MANIFEST.versions, image: { builtAt: MANIFEST.builtAt, gitCommit: MANIFEST.gitCommit, imageId: box.imageId },
    caps: cap ?? null, box, startedAt, finishedAt: new Date().toISOString(), ...outcome,
  };
  const receiptKey = outcome.runId && outcome.receipt ? outcome.runId : job.jobId;
  await put(`receipts/${receiptKey}.json`, JSON.stringify(record, null, 2));
  await pendingStatus.catch(() => {});                 // an in-flight status write never lands after the final one
  await put(`jobs/${job.jobId}.json`, JSON.stringify({ jobId: job.jobId, kind: job.kind, status: outcome.status, stack: job.stack ?? null, receiptId: receiptKey, startedAt, finishedAt: record.finishedAt, box, error: outcome.error ?? null, stoppedBy: outcome.stoppedBy ?? null }));
  await sqs.send(new DeleteMessageCommand({ QueueUrl: cfg.queueUrl, ReceiptHandle: msg.ReceiptHandle }));
  log('done:', outcome.status, 'receipt', receiptKey);
  await put(`logs/${job.jobId}/supervisor.log`, logLines.join('\n') + '\n', 'text/plain');
}

main().catch(e => { log('supervisor crashed:', e.stack || e.message); }).finally(() => {
  // systemd's SuccessAction/FailureAction power the box off; shutdown behaviour "terminate" destroys it.
  setTimeout(() => process.exit(0), 500);
});
