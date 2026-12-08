/**
 * deploy-api.mjs — package and deploy the job intake (infra/api.yaml).
 *
 *   node infra/deploy-api.mjs
 *
 * Secrets (the site-to-API proxy secret, the operator token, the IP-hash salt) are generated once into
 * %USERPROFILE%/.<prefix>/secrets.json (never in the repo; see infra/prefix.mjs). The Lambda receives only SHA-256 hashes of
 * the proxy secret and operator token; the proxy secret itself goes to the Vercel project's environment.
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DEFAULT_DAILY_CAP } from './api/intake.mjs';
import { PREFIX, stackName, localDir } from './prefix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGION = 'us-east-1';
const AWS_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
const aws = (...a) => execFileSync('aws', [...a, '--region', REGION, '--output', 'json'], { encoding: 'utf8', env: AWS_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// secrets, once
const secretsFile = path.join(localDir(), 'secrets.json');
if (!fs.existsSync(secretsFile)) {
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  fs.writeFileSync(secretsFile, JSON.stringify({ proxySecret: crypto.randomBytes(32).toString('hex'), operatorToken: crypto.randomBytes(32).toString('hex'), ipSalt: crypto.randomBytes(32).toString('hex') }, null, 2), { mode: 0o600 });
  log('generated secrets in', secretsFile);
}
const secrets = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));

// package: the Lambda keeps the repo's layout so relative imports resolve
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mieruka-api-'));
const files = ['infra/api/index.mjs', 'infra/api/intake.mjs', 'harness/hosted/targets.js', 'harness/hosted/providers.js', 'harness/hosted/agent-suite.js', 'harness/registry/security.js', 'harness/intake.js'];
for (const f of files) { fs.mkdirSync(path.join(stage, path.dirname(f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(stage, f)); }
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'mieruka-api', private: true, type: 'module' }));
const hash = sha256(files.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')).slice(0, 16);
const zip = path.join(os.tmpdir(), `mieruka-api-${hash}.zip`);
fs.rmSync(zip, { force: true });
execFileSync('tar', ['-a', '-c', '-f', zip, '-C', stage, 'package.json', 'infra', 'harness']);
const out = Object.fromEntries(JSON.parse(aws('cloudformation', 'describe-stacks', '--stack-name', stackName('foundation'))).Stacks[0].Outputs.map(o => [o.OutputKey, o.OutputValue]));
const key = `artifacts/api/${hash}.zip`;
aws('s3', 'cp', zip, `s3://${out.RunBucketName}/${key}`, '--only-show-errors');
log('code', key);

execFileSync('aws', ['cloudformation', 'deploy', '--region', REGION, '--stack-name', stackName('api'), '--template-file', path.join(ROOT, 'infra', 'api.yaml'),
  '--capabilities', 'CAPABILITY_NAMED_IAM', '--tags', `Project=${PREFIX}`, '--no-fail-on-empty-changeset',
  '--parameter-overrides', `Prefix=${PREFIX}`, `CodeBucket=${out.RunBucketName}`, `CodeKey=${key}`, `IpSalt=${secrets.ipSalt}`,
  `ProxySecretSha256=${sha256(secrets.proxySecret)}`, `OperatorTokenSha256=${sha256(secrets.operatorToken)}`,
  `DailyRunCap=${DEFAULT_DAILY_CAP}`], { stdio: 'inherit', env: AWS_ENV });   // explicit: a deploy keeps a parameter's previous value otherwise
const api = JSON.parse(aws('cloudformation', 'describe-stacks', '--stack-name', stackName('api'))).Stacks[0].Outputs.find(o => o.OutputKey === 'ApiUrl').OutputValue;
log('api url', api);
fs.writeFileSync(path.join(localDir(), 'api-url.txt'), api);
