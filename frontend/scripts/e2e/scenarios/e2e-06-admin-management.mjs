import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const adminEmail = process.env.POLARIS_E2E_ADMIN_EMAIL;
const adminPassword = process.env.POLARIS_E2E_ADMIN_PASSWORD;
const scenarioId = randomUUID().slice(0, 8);
const targetEmail = `e2e-harness-${Date.now()}-${scenarioId}@polaris-test.local`;
const targetName = `E2E-06 ${scenarioId}`;
const targetPassword = 'E2EtestPass123';
const suspensionReason = `E2E-06 temporary suspension ${scenarioId}`;
const adjustmentDescription = `E2E-06 support ${scenarioId}`;
const results = [];
let engineerBrowser;
let adminBrowser;
let targetTokenAfterReactivation;

if (!adminEmail || !adminPassword) {
  console.error('E2E-06 requires POLARIS_E2E_ADMIN_EMAIL and POLARIS_E2E_ADMIN_PASSWORD.');
  process.exit(2);
}

function inspectTarget() {
  return backendResult(`import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true,transactions:true}});
const output=user&&{id:user.id,role:user.role,status:user.status,statusReason:user.statusReason,balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,description,referenceId})=>({amount,type,description,referenceId}))};
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify(output));`, targetEmail);
}

function inspectRevocationKey(userId) {
  return backendResult(`import redis from './src/config/redis.js';
const value=await redis.get('user:passwordChangedAt:'+process.argv[1]);
await redis.quit();
console.log('RESULT '+JSON.stringify({present:value!==null,value}));`, userId);
}

function cleanupTarget() {
  return backendResult(`import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},select:{id:true}});
if(user) await redis.del('user:passwordChangedAt:'+user.id);
const deleted=await prisma.user.deleteMany({where:{email}});
const remaining=await prisma.user.findUnique({where:{email},select:{id:true}});
const revocationKey=user?await redis.get('user:passwordChangedAt:'+user.id):null;
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify({deleted:deleted.count,remaining:Boolean(remaining),revocationKeyRemains:revocationKey!==null}));`, targetEmail);
}

async function loginAsTarget() {
  return adminBrowser.evaluate(`(async()=>{
    const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:${JSON.stringify(targetEmail)},password:${JSON.stringify(targetPassword)}})});
    let body={};try{body=await response.json()}catch{}
    return {status:response.status,token:body.token||null,role:body.user?.role||null};
  })()`);
}

async function clickLastButton(text) {
  return adminBrowser.evaluate(`(()=>{
    const buttons=[...document.querySelectorAll('button')].filter((button)=>button.innerText.trim()===${JSON.stringify(text)}&&!button.disabled);
    const button=buttons.at(-1);if(!button)return false;button.click();return true;
  })()`);
}

try {
  engineerBrowser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await engineerBrowser.waitFor("Boolean(document.querySelector('#register-name'))", 'engineer registration form');
  await engineerBrowser.setValue('#register-name', targetName);
  await engineerBrowser.setValue('#register-email', targetEmail);
  await engineerBrowser.setValue('#register-password', targetPassword);
  assert.equal(await engineerBrowser.clickButton('Daftar & Klaim 5 Token'), true);
  await engineerBrowser.waitFor("location.pathname==='/dashboard'&&localStorage.getItem('polaris_token')", 'registered engineer session');
  const registeredTarget = await engineerBrowser.evaluate(`({token:localStorage.getItem('polaris_token'),user:JSON.parse(localStorage.getItem('polaris_user')||'null'),balance:localStorage.getItem('polaris_wallet_balance')})`);
  assert.equal(registeredTarget.user.email, targetEmail);
  assert.equal(registeredTarget.user.role, 'AUDIO_ENGINEER');
  assert.equal(registeredTarget.balance, '5');
  const initialTarget = inspectTarget();
  assert.equal(initialTarget.status, 'ACTIVE');
  assert.equal(initialTarget.balance, 5);
  results.push({ case: 'disposable_engineer_registration', passed: true, initialBalance: initialTarget.balance });

  await engineerBrowser.navigate(`${frontendUrl}/admin/users`);
  await engineerBrowser.waitFor("location.pathname==='/dashboard'", 'engineer redirected from admin route');
  const roleBoundary = await engineerBrowser.evaluate(`(async()=>{
    const token=localStorage.getItem('polaris_token');
    const response=await fetch('/api/v1/admin/users',{headers:{Authorization:'Bearer '+token}});
    return {status:response.status};
  })()`);
  assert.equal(roleBoundary.status, 403);
  results.push({ case: 'engineer_admin_route_and_api_denied', passed: true, route: '/dashboard', apiStatus: roleBoundary.status });

  adminBrowser = await ChromiumSession.launch(`${frontendUrl}/login`);
  await adminBrowser.waitFor("Boolean(document.querySelector('#login-email'))", 'admin login form');
  await adminBrowser.setValue('#login-email', adminEmail);
  await adminBrowser.setValue('#login-password', adminPassword);
  assert.equal(await adminBrowser.clickButton('Masuk ke Sistem'), true);
  await adminBrowser.waitFor("location.pathname==='/admin/users'&&JSON.parse(localStorage.getItem('polaris_user')||'null')?.role==='ADMIN'", 'admin users directory');
  results.push({ case: 'authorized_admin_login', passed: true });

  await adminBrowser.setValue('input[aria-label="Cari nama atau email pengguna"]', targetEmail);
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify(targetEmail)})&&[...document.querySelectorAll('button')].some((button)=>button.innerText.trim()==='Kelola')`, 'disposable engineer search result');
  assert.equal(await adminBrowser.clickButton('Kelola'), true);
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify(targetEmail)})&&document.body.innerText.includes('Penyesuaian Saldo Token')`, 'engineer detail drawer');
  results.push({ case: 'search_and_open_account_details', passed: true });

  assert.equal(await adminBrowser.clickButton('Top-Up (+)'), true);
  assert.equal(await adminBrowser.setValue('#admin-token-amount', '2'), true);
  assert.equal(await adminBrowser.setValue('#admin-token-desc', adjustmentDescription), true);
  assert.equal(await adminBrowser.clickButton('Terapkan Penyesuaian Token'), true);
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify('Penyesuaian token berhasil diproses')})`, 'token adjustment success notice');
  let state = inspectTarget();
  const adjustmentRows = state.transactions.filter((transaction) => transaction.type === 'TOPUP' && transaction.amount === 2 && transaction.description === adjustmentDescription);
  assert.equal(state.balance, 7);
  assert.equal(adjustmentRows.length, 1);
  results.push({ case: 'token_adjustment_and_ledger', passed: true, amount: 2, balance: state.balance, matchingLedgerRows: adjustmentRows.length });

  assert.equal(await adminBrowser.clickButton('Tangguhkan Akun'), true);
  await adminBrowser.waitFor("Boolean(document.querySelector('#suspend-reason-input'))", 'suspension confirmation dialog');
  assert.equal(await adminBrowser.setValue('#suspend-reason-input', suspensionReason), true);
  assert.equal(await adminBrowser.clickButton('Ya, Tangguhkan'), true);
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify(suspensionReason)})&&document.body.innerText.includes('Ditangguhkan')`, 'suspended account state');
  state = inspectTarget();
  assert.equal(state.status, 'SUSPENDED');
  assert.equal(state.statusReason, suspensionReason);
  const deniedLogin = await loginAsTarget();
  assert.equal(deniedLogin.status, 403);
  results.push({ case: 'suspension_persists_and_blocks_login', passed: true, status: state.status, loginStatus: deniedLogin.status, reasonPersisted: state.statusReason === suspensionReason });

  assert.equal(await adminBrowser.clickButton('Aktifkan Kembali'), true);
  await adminBrowser.waitFor(`document.body.innerText.includes('Aktifkan Kembali')===false&&document.body.innerText.includes('Tangguhkan Akun')`, 'reactivated account controls');
  state = inspectTarget();
  assert.equal(state.status, 'ACTIVE');
  assert.equal(state.statusReason, null);
  const restoredLogin = await loginAsTarget();
  assert.equal(restoredLogin.status, 200);
  assert.ok(restoredLogin.token);
  assert.equal(restoredLogin.role, 'AUDIO_ENGINEER');
  targetTokenAfterReactivation = restoredLogin.token;
  results.push({ case: 'reactivation_clears_reason_and_restores_login', passed: true, status: state.status, reasonCleared: state.statusReason === null, loginStatus: restoredLogin.status });

  assert.equal(await adminBrowser.clickButton('Cabut Semua Sesi'), true);
  await adminBrowser.waitFor("document.querySelector('[role=dialog]')?.innerText.toLowerCase().includes('cabut semua sesi')", 'session revocation confirmation dialog');
  assert.equal(await clickLastButton('Cabut Semua Sesi'), true);
  await adminBrowser.waitFor("document.body.innerText.includes('Semua sesi pengguna telah berhasil dicabut')", 'session revocation success notice');
  const revocationKey = inspectRevocationKey(state.id);
  assert.equal(revocationKey.present, true);
  const revokedSession = await adminBrowser.evaluate(`(async()=>{
    const response=await fetch('/api/v1/auth/me',{headers:{Authorization:'Bearer '+${JSON.stringify(targetTokenAfterReactivation)}}});
    return {status:response.status};
  })()`);
  assert.equal(revokedSession.status, 401);
  state = inspectTarget();
  assert.equal(state.status, 'ACTIVE');
  assert.equal(state.balance, 7);
  assert.equal(state.transactions.filter((transaction) => transaction.type === 'TOPUP' && transaction.amount === 2 && transaction.description === adjustmentDescription).length, 1);
  results.push({ case: 'explicit_session_revocation', passed: true, endpointStatus: revokedSession.status, redisRevocationKeyPresent: revocationKey.present });
  results.push({ case: 'final_account_and_ledger_state', passed: true, status: state.status, balance: state.balance, adminAdjustmentCount: 1 });
} catch (error) {
  results.push({ case: 'E2E-06', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanupTarget();
    assert.equal(cleaned.remaining, false, 'disposable engineer account deleted');
    assert.equal(cleaned.revocationKeyRemains, false, 'disposable engineer revocation key deleted');
    results.push({ case: 'cleanup_disposable_account_and_redis_key', passed: true, deleted: cleaned.deleted, accountRemains: cleaned.remaining, revocationKeyRemains: cleaned.revocationKeyRemains });
  } catch (error) {
    results.push({ case: 'cleanup_disposable_account_and_redis_key', passed: false, error: String(error) });
  }
  await engineerBrowser?.close();
  await adminBrowser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-06', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
