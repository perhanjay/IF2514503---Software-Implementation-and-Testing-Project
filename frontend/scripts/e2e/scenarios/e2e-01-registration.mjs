import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';
import { registerAndVerifyViaCapture } from '../verifySignup.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const email = `e2e-harness-${Date.now()}-${randomUUID().slice(0, 8)}@polaris-test.local`;
const password = 'E2EtestPass123';
let browser;
const results = [];

function queryAccount() {
  return backendResult(`import prisma from './src/config/prisma.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true,transactions:true}});
const output=user&&{id:user.id,balance:user.wallet?.balance,grants:user.transactions.filter((row)=>row.type==='WELCOME_GRANT').map((row)=>row.amount)};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, email);
}

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await registerAndVerifyViaCapture({
    browser,
    frontendUrl,
    name: 'E2E Harness User',
    email,
    password
  });

  await browser.waitFor("location.pathname==='/dashboard'&&document.body.innerText.includes('Studio Workspace')", 'usable dashboard');
  const initial = await browser.evaluate(`({
    route:location.pathname,
    balance:localStorage.getItem('polaris_wallet_balance'),
    email:JSON.parse(localStorage.getItem('polaris_user')||'null')?.email
  })`);
  assert.equal(initial.route, '/dashboard');
  assert.equal(initial.balance, '5');
  assert.equal(initial.email, email);
  results.push({ case: 'register_to_dashboard', passed: true, startingBalance: Number(initial.balance) });

  await browser.reload();
  const restored = await browser.waitFor(`location.pathname==='/dashboard'&&JSON.parse(localStorage.getItem('polaris_user')||'null')?.email===${JSON.stringify(email)}&&document.body.innerText.includes('Studio Workspace')`, 'session after reload');
  assert.equal(restored, true);
  assert.equal(await browser.evaluate("localStorage.getItem('polaris_wallet_balance')"), '5');
  results.push({ case: 'reload_preserves_session_and_balance', passed: true });

  const persisted = queryAccount();
  assert.equal(persisted.balance, 5);
  assert.deepEqual(persisted.grants, [5]);
  results.push({ case: 'postgres_wallet_and_welcome_grant', passed: true, balance: persisted.balance, welcomeGrantCount: persisted.grants.length });
} catch (error) {
  results.push({ case: 'E2E-01', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleanup = backendResult(`import prisma from './src/config/prisma.js';
const result=await prisma.user.deleteMany({where:{email:process.argv[1]}});
const remaining=await prisma.user.findUnique({where:{email:process.argv[1]}});
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deleted:result.count,remaining:Boolean(remaining)}));`, email);
    assert.equal(cleanup.remaining, false);
    results.push({ case: 'cleanup_disposable_account', passed: true, deleted: cleanup.deleted });
  } catch (error) {
    results.push({ case: 'cleanup_disposable_account', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-01', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
