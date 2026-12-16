import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult, projectRoot } from '../backend.mjs';
import { registerAndVerifyViaCapture } from '../verifySignup.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const scenarioId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${scenarioId}@polaris-test.local`;
const title = `E2E-03 Repair Journey ${scenarioId}`;
const password = 'E2EtestPass123';
const fixturePath = path.resolve(projectRoot, 'sample-stems/polaris_multitrack_session_passed.zip');
const AdmZip = createRequire(path.join(projectRoot, 'backend/package.json'))('adm-zip');
const results = [];
let browser;

function addTopUp() {
  return backendResult(`import prisma from './src/config/prisma.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true}});
if(!user?.wallet) throw new Error('test wallet was not created');
const result=await prisma.$transaction(async(tx)=>{
 const wallet=await tx.wallet.update({where:{userId:user.id},data:{balance:{increment:2}}});
 const transaction=await tx.tokenTransaction.create({data:{userId:user.id,walletId:wallet.id,amount:2,type:'TOPUP',description:'E2E-03 test-only seeded balance'}});
 return {balance:wallet.balance,transactionType:transaction.type,amount:transaction.amount};
});
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(result));`, email);
}

function inspectAccount() {
  return backendResult(`import prisma from './src/config/prisma.js';
const email=process.argv[1], title=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true,transactions:true,sessions:{where:{title},include:{tracks:{include:{diagnosticResult:true}},trackPairs:true}}}});
const session=user?.sessions[0];
const output=user&&{balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,referenceId})=>({amount,type,referenceId})),session:session&&{id:session.id,status:session.status,healthScore:session.healthScore,tracks:session.tracks.map(({fileName,instrumentLabel,detectedLabel,repairedStorageKey,status,diagnosticResult})=>({fileName,instrumentLabel,detectedLabel,repairedStorageKey,status,hasDiagnostic:Boolean(diagnosticResult)})),pairCount:session.trackPairs.length}};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, email, title);
}

function cleanup() {
  return backendResult(`import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import prisma from './src/config/prisma.js';
import { s3Client, BUCKET_NAME } from './src/config/s3.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},include:{sessions:{include:{tracks:true}}}});
const keys=[...new Set((user?.sessions||[]).flatMap((session)=>session.tracks.flatMap((track)=>[track.originalStorageKey,track.repairedStorageKey,track.rawPreviewKey,track.repairedPreviewKey].filter(Boolean))))];
for(const Key of keys) await s3Client.send(new DeleteObjectCommand({Bucket:BUCKET_NAME,Key}));
if(user) await prisma.user.delete({where:{id:user.id}});
const remaining=await prisma.user.findUnique({where:{email}});
const absent=[];
for(const Key of keys){try{await s3Client.send(new HeadObjectCommand({Bucket:BUCKET_NAME,Key}));}catch(error){if(error.name==='NotFound'||error.$metadata?.httpStatusCode===404) absent.push(Key);else throw error;}}
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deletedKeys:keys.length,absentKeys:absent.length,accountRemains:Boolean(remaining)}));`, email);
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
      if (new URL(event.response.url).pathname.endsWith(urlSuffix)) {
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
          headers: response.headers,
          bytes: Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8')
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

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await registerAndVerifyViaCapture({ browser, frontendUrl, name: 'E2E Repair Journey', email, password });
  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'dashboard after verification');

  const topUp = addTopUp();
  assert.deepEqual(topUp, { balance: 7, transactionType: 'TOPUP', amount: 2 });
  results.push({ case: 'seed_test_only_ledger_topup', passed: true, balance: topUp.balance, amount: topUp.amount });

  assert.equal(await browser.clickButton('Unggah Stem Pertama'), true);
  await browser.waitFor("Boolean(document.querySelector('[role=dialog] input[type=file]'))", 'upload dialog');
  assert.equal(await browser.setValue('#upload-session-title', title), true);
  assert.equal(await browser.setFileInput('[role=dialog] input[type=file]', fixturePath), true);
  await browser.waitFor("document.body.innerText.includes('1 Berkas Siap Diunggah:')", 'selected ZIP summary');
  assert.equal(await browser.clickButton('Mulai Transmisi Audio'), true);
  await browser.waitFor(`document.body.innerText.includes(${JSON.stringify(title)})&&document.body.innerText.includes('8 Stem')`, 'uploaded session', 90_000);

  assert.equal(await browser.clickButton('Mulai Deteksi AI Sekarang'), true, 'classification action available');
  const classificationDeadline = Date.now() + 90_000;
  let inspected;
  while (Date.now() < classificationDeadline) {
    inspected = inspectAccount();
    if (inspected.session?.tracks?.every((track) => track.detectedLabel)) break;
    await delay(1_000);
  }
  assert.ok(inspected?.session?.tracks?.every((track) => track.detectedLabel), 'all eight tracks classified');
  assert.equal(inspected.session.pairCount, 3);
  await browser.waitFor("document.body.innerText.includes('Pasangan Terdeteksi')", 'pair detection result');
  results.push({ case: 'classify_session_and_detect_pairs', passed: true, tracks: inspected.session.tracks.length, pairs: inspected.session.pairCount });

  assert.equal(await browser.clickButton('Konfirmasi & Lanjut ke Audit Fasa'), true);
  await browser.waitFor("document.body.innerText.includes('Audit 64/100')", 'pre-repair diagnostics', 120_000);
  inspected = inspectAccount();
  assert.equal(inspected.session.tracks.filter((track) => track.hasDiagnostic).length, 8);
  results.push({ case: 'diagnose_before_repair', passed: true, score: inspected.session.healthScore, diagnosticRows: inspected.session.tracks.filter((track) => track.hasDiagnostic).length });

  const sessionId = inspected.session.id;
  const accepted = await captureResponse(`/sessions/${sessionId}/repair-auto`, async () => {
    assert.equal(await browser.clickButton('Terapkan Perbaikan (5 Token)'), true, 'auto-repair action available');
  });
  assert.equal(accepted.status, 202);
  const reloaded = await captureResponse('/api/v1/sessions', () => browser.reload());
  assert.equal(reloaded.status, 200);
  const processing = JSON.parse(reloaded.bytes).sessions.find((session) => session.id === sessionId);
  assert.equal(processing?.status, 'PROCESSING', 'the reloaded page opened while the first repair was still active');
  const repairDeadline = Date.now() + 120_000;
  while (Date.now() < repairDeadline) {
    inspected = inspectAccount();
    if (inspected.session?.status === 'REPAIRED') break;
    await delay(1_000);
  }
  assert.equal(inspected.session.status, 'REPAIRED');
  assert.equal(inspected.session.tracks.filter((track) => track.status === 'REPAIRED' && track.repairedStorageKey).length, 8);
  assert.equal(inspected.transactions.filter(({ type, amount }) => type === 'DEDUCTION' && amount === -5).length, 1);
  assert.equal(inspected.transactions.filter(({ type }) => type === 'REFUND').length, 0);
  assert.equal(inspected.balance, 2);
  await browser.waitFor("document.body.innerText.includes('Perbaikan DSP Selesai Diterapkan')", 'repair completion in UI', 30_000);
  results.push({ case: 'dashboard_resumes_repair_after_reload', passed: true, statusAtReload: processing.status, statusAfterRepair: inspected.session.status });
  results.push({ case: 'auto_repair_and_wallet_ledger', passed: true, status: inspected.session.status, repairedTracks: inspected.session.tracks.filter((track) => track.repairedStorageKey).length, deduction: -5, refunds: 0, balance: inspected.balance });

  assert.equal(await browser.clickButton('Dengar Perbandingan A/B'), true, 'audition action available');
  await browser.waitFor("[...document.querySelectorAll('button')].some((button)=>button.innerText.trim().includes('Mono Check (L+R)'))", 'audition controls');
  await browser.waitFor("document.body.innerText.includes('B: Hasil Perbaikan')", 'repaired audio source loaded', 60_000);
  assert.equal(await browser.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find((item)=>item.innerText.includes('A: Audio Asli'));if(!button)return false;button.click();return true;})()`), true);
  await browser.waitFor(`[...document.querySelectorAll('button')].some((item)=>item.innerText.includes('A: Audio Asli')&&item.getAttribute('aria-pressed')==='true')`, 'A source selected');
  assert.equal(await browser.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find((item)=>item.innerText.includes('B: Hasil Perbaikan'));if(!button)return false;button.click();return true;})()`), true);
  await browser.waitFor(`[...document.querySelectorAll('button')].some((item)=>item.innerText.includes('B: Hasil Perbaikan')&&item.getAttribute('aria-pressed')==='true')`, 'B source selected');
  assert.equal(await browser.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find((item)=>item.innerText.includes('Mono Check (L+R)'));if(!button)return false;button.click();return true;})()`), true);
  await browser.waitFor(`[...document.querySelectorAll('button')].some((item)=>item.innerText.includes('Mono Check (L+R)')&&item.getAttribute('aria-pressed')==='true')`, 'mono check turns on');
  assert.equal(await browser.evaluate(`(()=>{const button=[...document.querySelectorAll('button')].find((item)=>item.innerText.includes('Mono Check (L+R)'));if(!button)return false;button.click();return true;})()`), true);
  await browser.waitFor(`[...document.querySelectorAll('button')].some((item)=>item.innerText.includes('Mono Check (L+R)')&&item.getAttribute('aria-pressed')==='false')`, 'mono check turns off');
  results.push({ case: 'ab_source_switching_and_mono_toggle', passed: true, modes: ['A', 'B'], mono: 'on then off' });

  const zip = await captureResponse('/download', async () => {
    assert.equal(await browser.clickButton('Unduh Paket ZIP'), true, 'repaired ZIP download available without clicking Segarkan');
  });
  assert.equal(zip.status, 200);
  assert.match(zip.mimeType, /application\/zip/);
  assert.equal(zip.bytes.subarray(0, 2).toString(), 'PK');
  const entries = new AdmZip(zip.bytes).getEntries();
  assert.equal(entries.length, 8);
  assert.ok(entries.every((entry) => entry.entryName.startsWith('FIXED_') && entry.getData().subarray(0, 4).toString() === 'fLaC'));
  inspected = inspectAccount();
  assert.equal(inspected.balance, 2);
  assert.deepEqual(inspected.transactions.filter(({ type }) => type === 'DEDUCTION'), [
    { type: 'DEDUCTION', amount: -5, referenceId: sessionId }
  ]);
  results.push({ case: 'repaired_zip_download_without_refresh_or_new_charge', passed: true, bytes: zip.bytes.length, status: zip.status, flacStems: entries.length, balance: inspected.balance });

  const pdf = await captureResponse('/report', async () => {
    assert.equal(await browser.clickButton('Unduh Laporan PDF (2 Token)'), true, 'PDF report download available');
  });
  assert.equal(pdf.status, 200);
  assert.match(pdf.mimeType, /application\/pdf/);
  assert.equal(pdf.bytes.subarray(0, 5).toString(), '%PDF-');
  inspected = inspectAccount();
  assert.equal(inspected.transactions.filter(({ type, amount }) => type === 'DEDUCTION' && amount === -2).length, 1);
  assert.equal(inspected.balance, 0);
  assert.equal(inspected.session.status, 'REPAIRED');
  results.push({ case: 'diagnostic_pdf_download_and_ledger', passed: true, bytes: pdf.bytes.length, status: pdf.status, contentType: pdf.mimeType, signature: '%PDF-', reportDeduction: -2, balance: inspected.balance });
} catch (error) {
  results.push({ case: 'E2E-03', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanup();
    assert.equal(cleaned.accountRemains, false, 'disposable account deleted');
    assert.equal(cleaned.deletedKeys, cleaned.absentKeys, 'all original and repaired S3 objects removed');
    results.push({ case: 'cleanup_account_and_s3_objects', passed: true, deletedKeys: cleaned.deletedKeys, verifiedAbsent: cleaned.absentKeys });
  } catch (error) {
    results.push({ case: 'cleanup_account_and_s3_objects', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-03', fixturePath, results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
