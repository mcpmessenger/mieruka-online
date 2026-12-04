/**
 * build-image.mjs — build the runner box image (AMI) from the committed HEAD.
 *
 *   node infra/build-image.mjs            (needs the <prefix>-foundation stack and the AWS CLI; prefix: infra/prefix.mjs)
 *
 *   1. git archive HEAD -> s3://<run bucket>/artifacts/images/<commit>.tar, presigned for one hour
 *   2. launch a builder instance (Ubuntu 24.04, tagged Project=<prefix>) with infra/box/build.sh as user-data
 *   3. follow the serial console until MIERUKA-BUILD-OK or MIERUKA-BUILD-FAILED (40 min limit)
 *   4. OK: image the stopped builder, wait until available, terminate the builder, write infra/images/<ami>.json
 *      FAILED or timeout: save the console output, terminate the builder, exit 1 (no image)
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PREFIX, stackName } from './prefix.mjs';
import { fillBuildScript, consoleText, buildStatus, manifestFromConsole } from './build-script.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGION = 'us-east-1';
// UTF-8 output: on Windows the AWS CLI otherwise fails to print console output that holds characters outside
// the code page ("'charmap' codec can't encode"), which hid a successful build from this script once.
const AWS_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
const aws = (...a) => execFileSync('aws', [...a, '--region', REGION, '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, env: AWS_ENV });
const awsJson = (...a) => JSON.parse(aws(...a) || 'null');
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const TAGS = kind => `ResourceType=${kind},Tags=[{Key=Project,Value=${PREFIX}},{Key=Role,Value=image-builder},{Key=Name,Value=${PREFIX}-image-builder}]`;

// tracked changes only: the image is built from the archive of HEAD, which never contains untracked files
const finishIdx = process.argv.indexOf('--finish');
const FINISH = finishIdx !== -1 ? process.argv[finishIdx + 1] : null;
const dirty = FINISH ? '' : git('status', '--porcelain', '--untracked-files=no', '--', 'harness', 'app', 'infra', 'package.json', 'package-lock.json');
if (dirty) throw new Error(`commit first: the image bakes HEAD, and these paths have changes:\n${dirty}`);
const commit = FINISH ? null : git('rev-parse', 'HEAD');
const out = Object.fromEntries(awsJson('cloudformation', 'describe-stacks', '--stack-name', stackName('foundation')).Stacks[0].Outputs.map(o => [o.OutputKey, o.OutputValue]));

let builder, baseAmi, console_ = '', result = null;
if (FINISH) {
  // resume: a builder that already powered itself off after MIERUKA-BUILD-OK
  builder = FINISH;
  const inst = awsJson('ec2', 'describe-instances', '--instance-ids', builder).Reservations[0].Instances[0];
  if (inst.State.Name !== 'stopped') throw new Error(`--finish needs a stopped builder; ${builder} is ${inst.State.Name}`);
  if (!(inst.Tags ?? []).some(t => t.Key === 'Role' && t.Value === 'image-builder')) throw new Error(`${builder} is not tagged Role=image-builder`);
  baseAmi = inst.ImageId;
  console_ = consoleText(awsJson('ec2', 'get-console-output', '--instance-id', builder, '--latest').Output);
  if (buildStatus(console_).result !== 'ok') throw new Error(`${builder}'s console has no MIERUKA-BUILD-OK; not imaging it`);
  result = 'ok';
  log('finishing builder', builder, '(console shows MIERUKA-BUILD-OK)');
}
// 1. source archive
if (!FINISH) {
const tar = path.join(process.env.TEMP ?? '/tmp', `mieruka-${commit.slice(0, 12)}.tar`);
execFileSync('git', ['archive', '--format=tar', '-o', tar, commit], { cwd: ROOT });
const key = `artifacts/images/${commit}.tar`;
aws('s3', 'cp', tar, `s3://${out.RunBucketName}/${key}`, '--only-show-errors');
const url = execFileSync('aws', ['s3', 'presign', `s3://${out.RunBucketName}/${key}`, '--expires-in', '3600', '--region', REGION], { encoding: 'utf8', env: AWS_ENV }).trim();
log('source', commit, `-> s3://${out.RunBucketName}/${key}`);

// 2. builder
const userData = fillBuildScript(fs.readFileSync(path.join(ROOT, 'infra', 'box', 'build.sh'), 'utf8'), { archiveUrl: url, gitCommit: commit });
const udFile = path.join(process.env.TEMP ?? '/tmp', 'mieruka-build-userdata.sh');
fs.writeFileSync(udFile, userData);
baseAmi = awsJson('ssm', 'get-parameter', '--name', '/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id').Parameter.Value;
const run = awsJson('ec2', 'run-instances', '--image-id', baseAmi, '--instance-type', 't3.large', '--count', '1',
  '--subnet-id', out.PublicSubnetId, '--security-group-ids', out.RunnerSecurityGroupId,
  '--instance-initiated-shutdown-behavior', 'stop',
  '--metadata-options', 'HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled',
  '--block-device-mappings', 'DeviceName=/dev/sda1,Ebs={VolumeSize=16,VolumeType=gp3,Encrypted=true,DeleteOnTermination=true}',
  '--tag-specifications', TAGS('instance'), TAGS('volume'),
  '--user-data', `file://${udFile}`);
fs.unlinkSync(udFile);
builder = run.Instances[0].InstanceId;
log('builder', builder, 'from', baseAmi);
}

const terminate = () => { try { aws('ec2', 'terminate-instances', '--instance-ids', builder); log('builder terminated'); } catch (e) { log('TERMINATE FAILED', e.message); } };
const saveConsole = (name, text) => { const f = path.join(ROOT, 'infra', 'images', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };

// 3. follow the console
let seenSteps = new Set(), consoleErrors = 0;
const deadline = Date.now() + 40 * 60_000;
while (!FINISH && Date.now() < deadline) {
  await sleep(30_000);
  try { console_ = consoleText(awsJson('ec2', 'get-console-output', '--instance-id', builder, '--latest').Output) || console_; consoleErrors = 0; }
  catch (e) { consoleErrors++; log('console read failed:', String(e.stderr || e.message).trim().slice(0, 200)); }
  const st = buildStatus(console_);
  for (const step of st.steps) if (!seenSteps.has(step)) { seenSteps.add(step); log('step:', step); }
  if (st.result) { result = st.result; break; }
}
if (result === null) {
  // never discard a builder that finished on its own: if it powered off but its console was not read, keep it
  const state = awsJson('ec2', 'describe-instances', '--instance-ids', builder).Reservations[0].Instances[0].State.Name;
  if (state === 'stopped') {
    saveConsole(`build-${commit.slice(0, 12)}-unread.console.txt`, console_);
    log(`BUILDER ${builder} POWERED OFF BUT ITS FINAL CONSOLE WAS NOT READ (${consoleErrors} failed reads). It is left stopped, not terminated; read its console and image it or terminate it by hand.`);
    process.exit(2);
  }
}
if (result !== 'ok') {
  const f = saveConsole(`build-${commit.slice(0, 12)}-${result ?? 'timeout'}.console.txt`, console_);
  log('BUILD', result ?? 'TIMED OUT', '- console saved to', f);
  log((console_.match(/MIERUKA-BUILD-FAILED[^\r\n]*/) || ['(no failure line)'])[0]);
  terminate();
  process.exit(1);
}
const manifest = manifestFromConsole(console_);   // null when not readable from the console: the image still carries /opt/mieruka/manifest.json
const imageCommit = manifest?.gitCommit ?? commit ?? (console_.match(/artifacts\/images\/([0-9a-f]{40})\.tar/) || [])[1] ?? 'unknown';
log('build ok;', manifest ? 'manifest read from the console' : 'manifest not readable from the console (the image carries it; the first box run reports it)', '- waiting for the builder to stop');
aws('ec2', 'wait', 'instance-stopped', '--instance-ids', builder);

// 4. image
const name = `mieruka-runner-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${imageCommit.slice(0, 7)}-${Date.now().toString(36)}`;
const tagImage = kind => `ResourceType=${kind},Tags=[{Key=Project,Value=${PREFIX}},{Key=Role,Value=runner-image},{Key=Name,Value=${name}},{Key=GitCommit,Value=${imageCommit}}]`;
const ami = awsJson('ec2', 'create-image', '--instance-id', builder, '--name', name, '--description', `Mieruka runner box, harness ${imageCommit.slice(0, 12)}${manifest ? `, Glazyr ${manifest.versions.glazyr.version}, Playwright MCP ${manifest.versions.playwrightMcp.version}` : ''}`,
  '--tag-specifications', tagImage('image'), tagImage('snapshot')).ImageId;
log('image', ami, name);
// poll for up to 30 minutes (the CLI waiter gives up after 10, which an image once exceeded)
for (let i = 0; ; i++) {
  const st = awsJson('ec2', 'describe-images', '--image-ids', ami).Images?.[0]?.State;
  if (st === 'available') break;
  if (st === 'failed' || i >= 120) throw new Error(`image ${ami} is ${st} after ${i * 15} s; the builder ${builder} is left stopped`);
  await sleep(15_000);
}
log('image available');
terminate();
const rec = { imageId: ami, name, region: REGION, gitCommit: imageCommit, builder, baseAmi, builtAt: manifest?.builtAt ?? null, manifest, manifestSource: manifest ? 'build console' : 'not read from the console; reported by the first box run' };
const f = path.join(ROOT, 'infra', 'images', `${ami}.json`);
fs.mkdirSync(path.dirname(f), { recursive: true });
fs.writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
log('wrote', path.relative(ROOT, f));
if (rec.manifest) console.log(JSON.stringify(rec.manifest.versions, null, 2));
