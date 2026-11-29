import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult, projectRoot } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const scenarioId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${scenarioId}@polaris-test.local`;
const title = `E2E-02 Studio Preparation ${scenarioId}`;
const password = 'E2EtestPass123';
const fixturePath = path.resolve(projectRoot, 'sample-stems/polaris_multitrack_session_passed.zip');
const results = [];
let browser;

function inspectSession() {
  return backendResult(`import prisma from './src/config/prisma.js';
const email=process.argv[1], title=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{sessions:{where:{title},include:{tracks:{include:{diagnosticResult:true}},trackPairs:true}}}});
const session=user?.sessions[0];
const output=session&&{id:session.id,status:session.status,sampleRate:session.sampleRate,healthScore:session.healthScore,tracks:session.tracks.map(({fileName,instrumentLabel,detectedLabel,diagnosticResult})=>({fileName,instrumentLabel,detectedLabel,hasDiagnostic:Boolean(diagnosticResult)})),pairCount:session.trackPairs.length};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, email, title);
}

function cleanup() {
  return backendResult(`import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import prisma from './src/config/prisma.js';
import { s3Client, BUCKET_NAME } from './src/config/s3.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},include:{sessions:{include:{tracks:true}}}});
const keys=[...new Set((user?.sessions||[]).flatMap((session)=>session.tracks.flatMap((track)=>[track.originalStorageKey,track.repairedStorageKey].filter(Boolean))))];
for(const Key of keys) await s3Client.send(new DeleteObjectCommand({Bucket:BUCKET_NAME,Key}));
if(user) await prisma.user.delete({where:{id:user.id}});
const remaining=await prisma.user.findUnique({where:{email}});
const absent=[];
for(const Key of keys){try{await s3Client.send(new HeadObjectCommand({Bucket:BUCKET_NAME,Key}));}catch(error){if(error.name==='NotFound'||error.$metadata?.httpStatusCode===404) absent.push(Key);else throw error;}}
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deletedKeys:keys.length,absentKeys:absent.length,accountRemains:Boolean(remaining)}));`, email);
}

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await browser.waitFor("Boolean(document.querySelector('#register-name'))", 'registration form');
  await browser.setValue('#register-name', 'E2E Studio Preparation');
  await browser.setValue('#register-email', email);
  await browser.setValue('#register-password', password);
  assert.equal(await browser.clickButton('Daftar & Klaim 5 Token'), true);
  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'dashboard after registration');
  results.push({ case: 'registration_to_dashboard', passed: true });

  assert.equal(await browser.clickButton('Unggah Stem Pertama'), true, 'upload action available');
  await browser.waitFor("Boolean(document.querySelector('[role=dialog] input[type=file]'))", 'upload dialog');
  assert.equal(await browser.setValue('#upload-session-title', title), true);
  assert.equal(await browser.setFileInput('[role=dialog] input[type=file]', fixturePath), true, 'sample ZIP selected');
  await browser.waitFor("document.body.innerText.includes('1 Berkas Siap Diunggah:')", 'selected ZIP summary');
  assert.equal(await browser.clickButton('Mulai Transmisi Audio'), true);
  await browser.waitFor(`document.body.innerText.includes(${JSON.stringify(title)})&&document.body.innerText.includes('8 Stem')`, 'uploaded session with eight stems', 90_000);
  const uploaded = inspectSession();
  assert.equal(uploaded.status, 'READY');
  assert.equal(uploaded.tracks.length, 8);
  results.push({ case: 'zip_upload_and_track_persistence', passed: true, sessionId: uploaded.id, tracks: uploaded.tracks.length });

  assert.equal(await browser.clickButton('Verifikasi Integritas'), true, 'integrity verification available');
  await browser.waitFor("document.body.innerText.includes('Integritas Sesi: PASSED')", 'integrity verification result');
  results.push({ case: 'integrity_verification', passed: true, result: 'PASSED' });

  assert.equal(await browser.clickButton('Mulai Deteksi AI Sekarang'), true, 'classification action available');
  const classificationDeadline = Date.now() + 90_000;
  let classified;
  while (Date.now() < classificationDeadline) {
    classified = inspectSession();
    if (classified?.tracks?.every((track) => track.detectedLabel)) break;
    await delay(1_000);
  }
  if (!classified?.tracks?.every((track) => track.detectedLabel)) {
    const pageText = await browser.evaluate('document.body.innerText.slice(-1800)');
    throw new Error(`Classification did not persist for all tracks. DB snapshot: ${JSON.stringify(classified)}. UI tail: ${pageText}`);
  }
  await browser.waitFor("document.body.innerText.includes('Pasangan Terdeteksi')", 'pair results');
  assert.equal(classified.tracks.length, 8);
  assert.ok(classified.tracks.every((track) => track.detectedLabel), 'each track has an AI classification');
  assert.equal(classified.pairCount, 3);
  results.push({ case: 'classification_and_pair_detection', passed: true, classifiedTracks: classified.tracks.filter((track) => track.detectedLabel).length, detectedPairs: classified.pairCount });

  const openedLabelEditor = await browser.evaluate(`(()=>{
    const track=[...document.querySelectorAll('article div')].find((node)=>node.children.length<8&&node.innerText?.includes('01_Kick_In.wav')&&[...node.querySelectorAll('button')].some((button)=>button.innerText.trim()==='Ubah'));
    const button=track&&[...track.querySelectorAll('button')].find((item)=>item.innerText.trim()==='Ubah');
    if(!button)return false; button.click(); return true;
  })()`);
  assert.equal(openedLabelEditor, true, 'kick label editor opened');
  const openedCategorySelect = await browser.evaluate(`(()=>{const button=[...document.querySelectorAll('button[aria-label="Pilih kategori instrumen"]')].find((item)=>item.offsetParent!==null);if(!button)return false;button.click();return true;})()`);
  assert.equal(openedCategorySelect, true, 'instrument category selector opened');
  const selectedKick = await browser.evaluate(`(()=>{const option=[...document.querySelectorAll('[role=option]')].find((item)=>item.innerText.trim()==='Drums: Kick');if(!option)return false;option.click();return true;})()`);
  assert.equal(selectedKick, true, 'Drums: Kick option selected');
  assert.equal(await browser.clickButton('Simpan'), true, 'label save action available');
  await browser.waitFor("document.body.innerText.includes('Drums: Kick')", 'updated kick label visible');
  results.push({ case: 'manual_instrument_label_correction', passed: true, fileName: '01_Kick_In.wav', label: 'Drums: Kick' });

  assert.equal(await browser.clickButton('Konfirmasi & Lanjut ke Audit Fasa'), true, 'classification finalization available');
  await browser.waitFor("document.body.innerText.includes('Audit 64/100')", 'completed DSP audit', 120_000);
  const audited = inspectSession();
  assert.equal(audited.status, 'READY');
  assert.equal(audited.tracks.filter((track) => track.hasDiagnostic).length, 8);
  assert.equal(audited.tracks.find((track) => track.fileName === '01_Kick_In.wav')?.instrumentLabel, 'Drums: Kick');
  results.push({ case: 'diagnostics_and_persisted_label', passed: true, healthScore: audited.healthScore, diagnosticRows: audited.tracks.filter((track) => track.hasDiagnostic).length });

  await browser.reload();
  await browser.waitFor(`location.pathname==='/dashboard'&&document.body.innerText.includes(${JSON.stringify(title)})&&document.body.innerText.includes('Audit 64/100')`, 'session and audit after reload', 60_000);
  results.push({ case: 'reload_persistence', passed: true });
} catch (error) {
  results.push({ case: 'E2E-02', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanup();
    assert.equal(cleaned.accountRemains, false, 'disposable account deleted');
    assert.equal(cleaned.deletedKeys, cleaned.absentKeys, 'all uploaded S3 objects removed');
    results.push({ case: 'cleanup_account_and_s3_objects', passed: true, deletedKeys: cleaned.deletedKeys, verifiedAbsent: cleaned.absentKeys });
  } catch (error) {
    results.push({ case: 'cleanup_account_and_s3_objects', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-02', fixturePath, results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
