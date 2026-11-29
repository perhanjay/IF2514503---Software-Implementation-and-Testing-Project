import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult, projectRoot } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const scenarioId = randomUUID().slice(0, 8);
const ownerEmail = `e2e-harness-${Date.now()}-${scenarioId}-owner@polaris-test.local`;
const attackerEmail = `e2e-harness-${Date.now()}-${scenarioId}-other@polaris-test.local`;
const password = 'E2EtestPass123';
const sourceFilename = 'e2e05_synthetic_bursts.wav';
const sourceBasename = sourceFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
const workDir = await mkdtemp(path.join(projectRoot, 'sample-stems', '.e2e05-'));
const wavPath = path.join(workDir, sourceFilename);
const regionNames = ['e2e05_intro', 'e2e05_middle', 'e2e05_outro'];
const results = [];
let ownerBrowser;
let attackerBrowser;
let splitId;

function makeBurstWav() {
  const sampleRate = 48_000;
  const frames = Math.round(sampleRate * 2.8);
  const data = Buffer.alloc(frames * 4);
  const bursts = [[0.2, 0.62, 220], [1.02, 1.44, 330], [2.0, 2.42, 440]];
  for (let frame = 0; frame < frames; frame += 1) {
    const time = frame / sampleRate;
    const active = bursts.find(([start, end]) => time >= start && time < end);
    const envelope = active ? 0.65 * Math.sin(Math.PI * (time - active[0]) / (active[1] - active[0])) : 0;
    const sample = Math.round(envelope * Math.sin(2 * Math.PI * (active?.[2] || 220) * time) * 32767);
    data.writeInt16LE(sample, frame * 4);
    data.writeInt16LE(sample, frame * 4 + 2);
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

async function register(browser, name, email) {
  await browser.waitFor("Boolean(document.querySelector('#register-name'))", 'registration form');
  await browser.setValue('#register-name', name);
  await browser.setValue('#register-email', email);
  await browser.setValue('#register-password', password);
  assert.equal(await browser.clickButton('Daftar & Klaim 5 Token'), true);
  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'dashboard after registration');
}

async function captureResponse(browser, urlSuffix, action) {
  let targetRequestId;
  let response;
  let removeResponseListener;
  let removeFinishedListener;
  const captured = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for response ${urlSuffix}`)), 60_000);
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

function inspectSplit() {
  return backendResult(`import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1],splitId=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true,transactions:true}});
const raw=splitId?await redis.get('workbench:split:'+splitId):null;
const manifest=raw?JSON.parse(raw):null;
const output=user&&{id:user.id,balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,referenceId})=>({amount,type,referenceId})),manifest};
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify(output));`, ownerEmail, splitId || '');
}

function cleanup() {
  return backendResult(`import {DeleteObjectCommand,HeadObjectCommand,ListObjectsV2Command} from '@aws-sdk/client-s3';
import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
import {s3Client,BUCKET_NAME} from './src/config/s3.js';
const ownerEmail=process.argv[1],attackerEmail=process.argv[2],preferredSplitId=process.argv[3];
const users=await prisma.user.findMany({where:{email:{in:[ownerEmail,attackerEmail]}}});
const owner=users.find((user)=>user.email===ownerEmail);
let splitIds=preferredSplitId?[preferredSplitId]:[];
if(owner&&!preferredSplitId){const keys=await redis.keys('workbench:split:*');for(const key of keys){const raw=await redis.get(key);if(raw&&JSON.parse(raw).userId===owner.id)splitIds.push(key.slice('workbench:split:'.length));}}
const storageKeys=new Set();
for(const id of splitIds){const raw=await redis.get('workbench:split:'+id);if(raw){const manifest=JSON.parse(raw);for(const asset of manifest.assets||[])if(asset.storageKey)storageKeys.add(asset.storageKey);if(manifest.userId){const safeName=process.argv[4];storageKeys.add('workbench/'+manifest.userId+'/split-'+id+'/source_'+safeName);}}}
if(owner){let continuationToken;do{const page=await s3Client.send(new ListObjectsV2Command({Bucket:BUCKET_NAME,Prefix:'workbench/'+owner.id+'/split-',ContinuationToken:continuationToken}));for(const object of page.Contents||[])if(object.Key)storageKeys.add(object.Key);continuationToken=page.IsTruncated?page.NextContinuationToken:undefined;}while(continuationToken);}
for(const Key of storageKeys)await s3Client.send(new DeleteObjectCommand({Bucket:BUCKET_NAME,Key}));
if(users.length)await prisma.user.deleteMany({where:{id:{in:users.map((user)=>user.id)}}});
for(const id of splitIds)await redis.del('workbench:split:'+id);
const remaining=await prisma.user.count({where:{email:{in:[ownerEmail,attackerEmail]}}});
const absent=[];for(const Key of storageKeys){try{await s3Client.send(new HeadObjectCommand({Bucket:BUCKET_NAME,Key}));}catch(error){if(error.name==='NotFound'||error.$metadata?.httpStatusCode===404)absent.push(Key);else throw error;}}
const remainingManifests=await Promise.all(splitIds.map((id)=>redis.get('workbench:split:'+id)));
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify({deletedKeys:storageKeys.size,absentKeys:absent.length,deletedManifests:splitIds.length,remainingManifests:remainingManifests.filter(Boolean).length,accountsRemaining:remaining}));`, ownerEmail, attackerEmail, splitId || '', sourceBasename);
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
  return names.sort();
}

async function selectExportFormat(browser, label) {
  assert.equal(await browser.evaluate(`(()=>{const button=document.querySelector('button[aria-label="Pilih format ekspor hasil pemecahan aset"]');if(!button)return false;button.click();return true;})()`), true);
  assert.equal(await browser.evaluate(`(()=>{const option=[...document.querySelectorAll('[role=option]')].find((item)=>item.innerText.trim()===${JSON.stringify(label)});if(!option)return false;option.click();return true;})()`), true, `${label} option available`);
  await browser.waitFor(`document.querySelector('button[aria-label="Pilih format ekspor hasil pemecahan aset"]')?.innerText.includes(${JSON.stringify(label)})`, `${label} selection`);
}

try {
  const wav = makeBurstWav();
  await writeFile(wavPath, wav);
  assert.equal((await stat(wavPath)).size, wav.length);

  ownerBrowser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await register(ownerBrowser, 'E2E Split Owner', ownerEmail);
  await ownerBrowser.navigate(`${frontendUrl}/workbench?tab=splitter`);
  await ownerBrowser.waitFor("location.pathname==='/workbench'&&document.body.innerText.includes('Pemecah Aset Audio Multi-Region')", 'asset splitter tab');
  assert.equal(await ownerBrowser.setFileInput('#workbench-tabpanel label input[type=file]', wavPath), true, 'synthetic WAV selected in splitter');
  try {
    await ownerBrowser.waitFor("document.body.innerText.includes('Daftar Region (3)')", 'three detected bursts', 60_000);
  } catch (error) {
    const page = await ownerBrowser.evaluate(`({tail:document.body.innerText.slice(-2200),inputs:[...document.querySelectorAll('input[type=file]')].map((input)=>({value:input.value,files:input.files?.length})),regionInputs:document.querySelectorAll('input[aria-label^="Nama berkas aset"]').length})`);
    throw new Error(`${error.message}; splitter snapshot: ${JSON.stringify(page)}`);
  }
  assert.equal(await ownerBrowser.evaluate("document.querySelectorAll('input[aria-label^=\"Nama berkas aset\"]').length"), 3);
  for (let index = 0; index < regionNames.length; index += 1) {
    assert.equal(await ownerBrowser.setValue(`input[aria-label="Nama berkas aset ${index + 1}"]`, regionNames[index]), true);
  }
  assert.equal(await ownerBrowser.evaluate(`(()=>{const button=[...document.querySelectorAll('[role=radio]')].find((item)=>item.innerText.trim()==='30 ms');if(!button)return false;button.click();return true;})()`), true, '30ms fade option available');
  await ownerBrowser.waitFor("[...document.querySelectorAll('[role=radio]')].some((button)=>button.innerText.trim()==='30 ms'&&button.getAttribute('aria-checked')==='true')", '30ms fade selected');
  for (let index = 0; index < regionNames.length; index += 1) {
    await ownerBrowser.waitFor(`document.querySelector('input[aria-label="Nama berkas aset ${index + 1}"]')?.value===${JSON.stringify(regionNames[index])}`, `region ${index + 1} renamed`);
  }
  results.push({ case: 'load_and_edit_three_detected_regions', passed: true, sourceDurationSec: 2.8, regionNames, fadeMs: 30 });

  const splitResponse = await captureResponse(ownerBrowser, '/workbench/split', async () => {
    assert.equal(await ownerBrowser.clickButton('Proses & Potong 3 Aset (3 Token)'), true, 'split action available');
  });
  assert.equal(splitResponse.status, 200);
  const splitResult = JSON.parse(splitResponse.body.toString('utf8'));
  splitId = splitResult.splitId;
  assert.ok(splitId);
  assert.equal(splitResult.totalAssets, 3);
  assert.equal(splitResult.fadeMs, 30);
  await ownerBrowser.waitFor("document.body.innerText.includes('Hasil Pemecahan Aset (3 Berkas)')", 'split result rendered', 30_000);
  let inspected = inspectSplit();
  assert.equal(inspected.balance, 2);
  assert.equal(inspected.transactions.filter(({type,amount,referenceId})=>type==='DEDUCTION'&&amount===-3&&referenceId===splitId).length, 1);
  assert.deepEqual(inspected.manifest.assets.map((asset)=>asset.name), regionNames);
  assert.equal(inspected.manifest.assets.length, 3);
  results.push({ case: 'split_persistence_and_wallet_debit', passed: true, status: splitResponse.status, splitId, assets: inspected.manifest.assets.map(({name,fileName,durationSec})=>({name,fileName,durationSec})), deduction: -3, balance: inspected.balance });

  attackerBrowser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await register(attackerBrowser, 'E2E Split Other User', attackerEmail);
  const denied = await attackerBrowser.evaluate(`(async()=>{const token=localStorage.getItem('polaris_token');const response=await fetch('/api/v1/workbench/splits/${splitId}/download-zip?format=mp3_320',{headers:{Authorization:'Bearer '+token}});return {status:response.status,body:await response.json()};})()`);
  assert.equal(denied.status, 403);
  results.push({ case: 'cross_user_export_denied', passed: true, status: denied.status });

  await selectExportFormat(ownerBrowser, 'MP3 320 kbps');
  const mp3 = await captureResponse(ownerBrowser, `/splits/${splitId}/download-zip?format=mp3_320`, async () => {
    assert.equal(await ownerBrowser.clickButton('Unduh Semua Aset (ZIP)'), true, 'owner MP3 export action available');
  });
  assert.equal(mp3.status, 200);
  assert.match(mp3.mimeType, /application\/zip/);
  assert.equal(mp3.body.subarray(0,2).toString(), 'PK');
  assert.deepEqual(zipEntryNames(mp3.body), regionNames.map((name)=>`${name}.mp3`).sort());
  results.push({ case: 'mp3_320_export_contents', passed: true, status: mp3.status, bytes: mp3.body.length, entries: zipEntryNames(mp3.body) });

  await selectExportFormat(ownerBrowser, 'FLAC 24-bit');
  const flac = await captureResponse(ownerBrowser, `/splits/${splitId}/download-zip?format=flac24`, async () => {
    assert.equal(await ownerBrowser.clickButton('Unduh Semua Aset (ZIP)'), true, 'owner FLAC export action available');
  });
  assert.equal(flac.status, 200);
  assert.match(flac.mimeType, /application\/zip/);
  assert.equal(flac.body.subarray(0,2).toString(), 'PK');
  assert.deepEqual(zipEntryNames(flac.body), regionNames.map((name)=>`${name}.flac`).sort());
  inspected = inspectSplit();
  assert.equal(inspected.balance, 2);
  results.push({ case: 'flac_24_export_contents', passed: true, status: flac.status, bytes: flac.body.length, entries: zipEntryNames(flac.body), balanceUnchanged: inspected.balance });
} catch (error) {
  results.push({ case: 'E2E-05', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanup();
    assert.equal(cleaned.accountsRemaining, 0, 'both disposable accounts deleted');
    assert.equal(cleaned.remainingManifests, 0, 'Redis split manifest removed');
    assert.equal(cleaned.deletedKeys, cleaned.absentKeys, 'source and output S3 objects removed');
    results.push({ case: 'cleanup_accounts_redis_and_s3', passed: true, deletedManifests: cleaned.deletedManifests, deletedKeys: cleaned.deletedKeys, verifiedAbsent: cleaned.absentKeys });
  } catch (error) {
    results.push({ case: 'cleanup_accounts_redis_and_s3', passed: false, error: String(error) });
  }
  await ownerBrowser?.close();
  await attackerBrowser?.close();
  await rm(workDir, { recursive: true, force: true });
}

console.log(JSON.stringify({ scenario: 'E2E-05', sourceFilename, durationSec: 2.8, results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
