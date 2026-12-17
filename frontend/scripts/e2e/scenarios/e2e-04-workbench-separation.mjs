import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult, projectRoot } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const scenarioId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${scenarioId}@polaris-test.local`;
const password = 'E2EtestPass123';
const sourceFilename = 'e2e04_synthetic_mix.wav';
const workDir = await mkdtemp(path.join(projectRoot, 'sample-stems', '.e2e04-'));
const wavPath = path.join(workDir, sourceFilename);
const results = [];
let browser;
let jobId;

function makeSyntheticWav() {
  const sampleRate = 48_000;
  const frames = Math.round(sampleRate * 2.8);
  const data = Buffer.alloc(frames * 2 * 2);
  const components = [110, 220, 440, 880];
  for (let frame = 0; frame < frames; frame += 1) {
    const time = frame / sampleRate;
    const left = components.reduce((sum, freq, index) => sum + Math.sin(2 * Math.PI * freq * time + index * 0.27) / 4, 0);
    const right = components.reduce((sum, freq, index) => sum + Math.sin(2 * Math.PI * freq * time + index * 0.41) / 4, 0);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left * 0.72)) * 32767), frame * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, right * 0.72)) * 32767), frame * 4 + 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function captureResponse(urlSuffix, action) {
  let targetRequestId;
  let response;
  let removeResponseListener;
  let removeFinishedListener;
  const captured = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for response ${urlSuffix}`)), 30_000);
    const finish = (callback, value) => {
      clearTimeout(timer);
      removeResponseListener?.();
      removeFinishedListener?.();
      callback(value);
    };
    removeResponseListener = browser.on('Network.responseReceived', (event) => {
      if (event.response.url.includes(urlSuffix)) {
        targetRequestId = event.requestId;
        response = event.response;
      }
    });
    removeFinishedListener = browser.on('Network.loadingFinished', async (event) => {
      if (!targetRequestId || event.requestId !== targetRequestId) return;
      try {
        const body = await browser.command('Network.getResponseBody', { requestId: targetRequestId });
        finish(resolve, {
          status: response.status,
          mimeType: response.mimeType,
          body: Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8')
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  });
  try {
    await action();
    return await captured;
  } catch (error) {
    removeResponseListener?.();
    removeFinishedListener?.();
    throw error;
  }
}

function inspectWorkbench() {
  return backendResult(`import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1], jobId=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true,transactions:true,sessions:{include:{tracks:true}}}});
const raw=jobId?await redis.get('workbench:job:'+jobId):null;
const job=raw?JSON.parse(raw):null;
const output=user&&{userId:user.id,balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,referenceId,description})=>({amount,type,referenceId,description})),sessions:user.sessions.map((session)=>({id:session.id,title:session.title,status:session.status,sampleRate:session.sampleRate,tracks:session.tracks.map(({fileName,originalStorageKey,instrumentLabel,durationSec})=>({fileName,originalStorageKey,instrumentLabel,durationSec}))})),job:job&&{jobId:job.jobId,status:job.status,fileName:job.fileName,sourceStorageKey:job.sourceStorageKey,durationSec:job.durationSec,stems:job.stems}};
await prisma.$disconnect();
await redis.quit();
console.log('RESULT '+JSON.stringify(output));`, email, jobId || '');
}

function seedWallet() {
  return backendResult(`import prisma from './src/config/prisma.js';
import { WalletService } from './src/services/walletService.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]}});
if(!user) throw new Error('test user was not created');
const result=await WalletService.creditToken(user.id,3,'TOPUP','E2E-04 test-only balance');
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({balance:result.wallet.balance,amount:result.transaction.amount,type:result.transaction.type}));`, email);
}

function createSignupFixture() {
  return backendResult(`import bcrypt from 'bcryptjs';
import redis from './src/config/redis.js';
import { EmailVerificationService } from './src/services/emailVerificationService.js';
const passwordHash=await bcrypt.hash(process.argv[2],10);
const {token}=await EmailVerificationService.createPendingSignup({name:'E2E Real Separation',email:process.argv[1],passwordHash});
await redis.quit();
console.log('RESULT '+JSON.stringify(token));`, email, password);
}

function cleanup() {
  return backendResult(`import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
import { s3Client, BUCKET_NAME } from './src/config/s3.js';
import { EmailVerificationService } from './src/services/emailVerificationService.js';
const email=process.argv[1], preferredJobId=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{sessions:{include:{tracks:true}}}});
const jobIds=preferredJobId?[preferredJobId]:[];
if(user&&!preferredJobId){const keys=await redis.keys('workbench:job:*');for(const key of keys){const raw=await redis.get(key);if(raw&&JSON.parse(raw).userId===user.id)jobIds.push(key.slice('workbench:job:'.length));}}
const keys=new Set((user?.sessions||[]).flatMap((session)=>session.tracks.flatMap((track)=>[track.originalStorageKey,track.rawPreviewKey])).filter(Boolean));
for(const id of jobIds){const raw=await redis.get('workbench:job:'+id);if(raw){const job=JSON.parse(raw);if(job.sourceStorageKey)keys.add(job.sourceStorageKey);for(const stem of job.stems||[]){if(stem.storageKey)keys.add(stem.storageKey);if(stem.previewStorageKey)keys.add(stem.previewStorageKey);}}}
for(const Key of keys) await s3Client.send(new DeleteObjectCommand({Bucket:BUCKET_NAME,Key}));
if(user) await prisma.user.delete({where:{id:user.id}});
await EmailVerificationService.rollbackPendingSignup(email);
for(const id of jobIds) await redis.del('workbench:job:'+id);
const remaining=await prisma.user.findUnique({where:{email}});
const absent=[];
for(const Key of keys){try{await s3Client.send(new HeadObjectCommand({Bucket:BUCKET_NAME,Key}));}catch(error){if(error.name==='NotFound'||error.$metadata?.httpStatusCode===404)absent.push(Key);else throw error;}}
const remainingJobs=await Promise.all(jobIds.map((id)=>redis.get('workbench:job:'+id)));
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify({deletedKeys:keys.size,absentKeys:absent.length,deletedJobs:jobIds.length,remainingJobs:remainingJobs.filter(Boolean).length,accountRemains:Boolean(remaining)}));`, email, jobId || '');
}

function zipEntryNames(zip) {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const names = [];
  let cursor = zip.indexOf(signature);
  while (cursor >= 0 && cursor + 46 <= zip.length) {
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    names.push(zip.toString('utf8', cursor + 46, cursor + 46 + nameLength));
    cursor = zip.indexOf(signature, cursor + 46 + nameLength + extraLength + commentLength);
  }
  return names;
}

try {
  const wav = makeSyntheticWav();
  await writeFile(wavPath, wav);
  assert.equal((await stat(wavPath)).size, wav.length);
  const verificationToken = createSignupFixture();
  browser = await ChromiumSession.launch(`${frontendUrl}/verify-email?token=${encodeURIComponent(verificationToken)}`);
  await browser.command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: workDir });
  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'dashboard after email verification');
  assert.deepEqual(seedWallet(), { balance: 8, amount: 3, type: 'TOPUP' });
  results.push({ case: 'verified_fixture_and_test_wallet', passed: true, startingBalance: 8 });

  await browser.navigate(`${frontendUrl}/workbench`);
  await browser.waitFor("location.pathname==='/workbench'&&document.body.innerText.includes('Pemisah Stem Audio AI')", 'workbench separator');
  assert.equal(await browser.setFileInput('input[aria-label="Pilih berkas audio untuk pemisahan stem"]', wavPath), true);
  try {
    await browser.waitFor("[...document.querySelectorAll('button')].some((button)=>button.innerText.includes('Mulai Pemisahan Stem (5 Token)')&&!button.disabled)", 'selected input and enabled separation action');
  } catch (error) {
    const page = await browser.evaluate(`({tail:document.body.innerText.slice(-1400),fileInputs:[...document.querySelectorAll('input[type=file]')].map((input)=>({label:input.getAttribute('aria-label'),files:input.files?.length,value:input.value}))})`);
    throw new Error(`${error.message}; selection snapshot: ${JSON.stringify(page)}`);
  }
  assert.ok((await browser.evaluate('document.body.innerText')).includes(sourceFilename), 'selected source filename visible');
  const response = await captureResponse('/workbench/separate', async () => {
    assert.equal(await browser.clickButton('Mulai Pemisahan Stem (5 Token)'), true, 'start separation action available');
  });
  assert.equal(response.status, 202);
  const started = JSON.parse(response.body.toString('utf8'));
  jobId = started.jobId;
  assert.ok(jobId, 'separation response returns a job ID');
  results.push({ case: 'separation_submission', passed: true, status: response.status, jobId, charged: started.tokensCharged, responseBalance: started.walletBalance });

  await browser.waitFor("/Dalam Antrean|Sedang Diproses/.test(document.body.innerText)", 'visible separation progress before reload');
  const runningPage = await browser.evaluate('performance.timeOrigin');
  await browser.reload();
  const statusPath = `/api/v1/workbench/jobs/${jobId}`;
  await browser.waitFor(
    `performance.timeOrigin !== ${runningPage} && performance.getEntriesByType('resource').some(
      (entry) => new URL(entry.name).pathname === ${JSON.stringify(statusPath)}
    )`,
    'the new document polls the same separation job after reload'
  );
  results.push({ case: 'running_job_resumes_after_reload', passed: true, jobId });

  const processingDeadline = Date.now() + 600_000;
  let state;
  while (Date.now() < processingDeadline) {
    state = inspectWorkbench();
    if (state.job?.status === 'COMPLETED' || state.job?.status === 'FAILED') break;
    await delay(2_000);
  }
  assert.equal(state?.job?.status, 'COMPLETED', `real separation completes: ${state?.job?.error || 'timeout'}`);
  assert.deepEqual(state.job.stems.map((stem) => stem.name).sort(), ['bass', 'drums', 'other', 'vocals']);
  assert.ok(state.job.stems.every((stem) => Math.abs(stem.durationSec - 2.8) <= 0.1), 'each output duration is aligned within 0.1 sec');
  assert.equal(state.balance, 3);
  assert.equal(state.transactions.filter(({type,amount,referenceId})=>type==='DEDUCTION'&&amount===-5&&referenceId===jobId).length,1);
  await browser.waitFor("document.body.innerText.includes('Pratinjau Sinkron 4 Stem')&&document.body.innerText.includes('Putar Semua')", 'completed stems and preview controls', 600_000);
  const renderedStemCount = await browser.evaluate(`document.querySelectorAll('#workbench-tabpanel article').length`);
  assert.equal(renderedStemCount, 4);
  results.push({ case: 'real_demucs_output_and_alignment', passed: true, stems: state.job.stems.map(({name,durationSec})=>({name,durationSec})), deductionCount: 1, balance: state.balance });

  const completedPage = await browser.evaluate('performance.timeOrigin');
  await browser.reload();
  await browser.waitFor(
    `performance.timeOrigin !== ${completedPage} && document.querySelectorAll('#workbench-tabpanel article').length === 4`,
    'original four stems restored after reloading a completed job'
  );

  await browser.waitFor("[...document.querySelectorAll('button')].some((button)=>button.innerText.trim()==='Putar Semua'&&!button.disabled)", 'decoded stem buffers', 120_000);
  assert.equal(await browser.clickButton('Putar Semua'), true);
  await browser.waitFor("[...document.querySelectorAll('button')].some((button)=>button.innerText.trim()==='Jeda')", 'synchronized preview playback started');
  const previewDurations = await browser.evaluate(`[...document.querySelectorAll('#workbench-tabpanel article')].map((card)=>card.innerText.match(/([0-9]+\\.[0-9]{2}) dtk/)?.[1]).filter(Boolean)`);
  assert.equal(previewDurations.length, 4);
  assert.ok(previewDurations.every((duration)=>Math.abs(Number(duration)-2.8)<=0.1));
  await browser.evaluate(`(()=>[...document.querySelectorAll('button')].find((button)=>button.getAttribute('aria-label')==='Hentikan pemutaran')?.click())()`);
  results.push({ case: 'four_stem_audio_preview', passed: true, decodedStemCount: previewDurations.length, durations: previewDurations });

  const zipResponse = await captureResponse(`${statusPath}/download-zip?format=auto`, async () => {
    assert.equal(await browser.clickButton('Unduh Semua Stem (ZIP)'), true, 'ZIP export action available');
  });
  assert.equal(zipResponse.status, 200);
  assert.match(zipResponse.mimeType, /application\/zip/);
  assert.equal(zipResponse.body.subarray(0,2).toString(), 'PK');
  const entries = zipEntryNames(zipResponse.body).sort();
  assert.deepEqual(entries, ['bass.flac','drums.flac','other.flac','vocals.flac']);
  const downloadPath = path.join(workDir, 'Polaris_Workbench_e2e04_synthetic_mix_Stems.zip');
  const downloadDeadline = Date.now() + 10_000;
  let downloaded;
  while (Date.now() < downloadDeadline) {
    try {
      downloaded = await readFile(downloadPath);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(150);
    }
  }
  assert.deepEqual(downloaded, zipResponse.body, 'Chromium saved the complete ZIP');
  const afterDownload = inspectWorkbench();
  assert.equal(afterDownload.balance, 3);
  assert.deepEqual(
    afterDownload.transactions.filter(({ type }) => type === 'DEDUCTION').map(({ amount, referenceId }) => ({ amount, referenceId })),
    [{ amount: -5, referenceId: jobId }],
    'both reloads and the reloaded download preserve the single separation debit'
  );
  results.push({ case: 'zip_export_after_reload_with_single_debit', passed: true, status: zipResponse.status, contentType: zipResponse.mimeType, bytes: zipResponse.body.length, entries, deductionCount: 1, balance: afterDownload.balance });

  const invalidRequest = await browser.evaluate(`(async()=>{
    const token=localStorage.getItem('polaris_token');
    const res=await fetch('/api/v1/workbench/jobs/${jobId}/send-to-session',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({stemNames:['vocals','invalid-stem']})});
    return {status:res.status,body:await res.json()};
  })()`);
  assert.equal(invalidRequest.status, 400);
  results.push({ case: 'invalid_stem_handoff_rejected', passed: true, status: invalidRequest.status });

  assert.equal(await browser.clickButton('Kirim ke Studio Workspace'), true, 'valid handoff action available');
  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'Studio Workspace after handoff', 30_000);
  const handoffDeadline = Date.now() + 30_000;
  while (Date.now() < handoffDeadline) {
    state = inspectWorkbench();
    if (state.sessions.length) break;
    await delay(500);
  }
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].status, 'READY');
  assert.equal(state.sessions[0].tracks.length, 4);
  assert.equal(state.sessions[0].sampleRate, 48_000);
  assert.equal(state.balance, 3);
  results.push({ case: 'valid_studio_handoff_and_database_state', passed: true, status: state.sessions[0].status, tracks: state.sessions[0].tracks.length, sampleRate: state.sessions[0].sampleRate, balance: state.balance });
} catch (error) {
  results.push({ case: 'E2E-04', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanup();
    assert.equal(cleaned.accountRemains, false, 'disposable account deleted');
    assert.equal(cleaned.remainingJobs, 0, 'workbench Redis job removed');
    assert.equal(cleaned.deletedKeys, cleaned.absentKeys, 'source, output, and Studio S3 objects removed');
    results.push({ case: 'cleanup_account_redis_and_s3', passed: true, deletedJobs: cleaned.deletedJobs, deletedKeys: cleaned.deletedKeys, verifiedAbsent: cleaned.absentKeys });
  } catch (error) {
    results.push({ case: 'cleanup_account_redis_and_s3', passed: false, error: String(error) });
  }
  await browser?.close();
  await rm(workDir, { recursive: true, force: true });
}

console.log(JSON.stringify({ scenario: 'E2E-04', sourceFilename, durationSec: 2.8, results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
