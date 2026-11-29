import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const runId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${runId}@polaris-test.local`;
const name = `E2E-09 ${runId}`;
const password = 'E2EtestPass123';
const results = [];
let browser;

function inspectWallet() {
  return backendResult(`import prisma from './src/config/prisma.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]},include:{wallet:true,transactions:true}});
const output=user&&{id:user.id,balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,description})=>({amount,type,description}))};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, email);
}

function cleanupUser() {
  return backendResult(`import prisma from './src/config/prisma.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const deleted=await prisma.user.deleteMany({where:{email:process.argv[1]}});
const remaining=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const remainingTransactions=user?await prisma.tokenTransaction.count({where:{userId:user.id}}):0;
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deleted:deleted.count,remaining:Boolean(remaining),remainingTransactions}));`, email);
}

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await browser.waitFor("Boolean(document.querySelector('#register-name'))", 'registration form');
  await browser.setValue('#register-name', name);
  await browser.setValue('#register-email', email);
  await browser.setValue('#register-password', password);
  assert.equal(await browser.clickButton('Daftar & Klaim 5 Token'), true);
  await browser.waitFor("location.pathname==='/dashboard'", 'registered engineer dashboard');
  let state = inspectWallet();
  assert.equal(state.balance, 5);
  assert.equal(state.transactions.filter((row) => row.type === 'WELCOME_GRANT' && row.amount === 5).length, 1);
  results.push({ case: 'register_with_initial_wallet', passed: true, balance: state.balance });

  await browser.navigate(`${frontendUrl}/billing`);
  await browser.waitFor("location.pathname==='/billing'&&document.body.innerText.includes('Dompet & Kuota Token')&&document.querySelector('[aria-labelledby=\"wallet-balance-heading\"]')", 'wallet billing page');
  await browser.waitFor("document.querySelector('[aria-labelledby=\"wallet-balance-heading\"]')?.innerText.includes('5')", 'initial wallet balance visible');
  results.push({ case: 'billing_page_loads_wallet_and_ledger', passed: true });

  assert.equal(await browser.clickButton('Klaim Token Harian'), true);
  await browser.waitFor("document.body.innerText.includes('Selamat! Jatah 2 token gratis harian telah ditambahkan ke dompet Anda')", 'daily claim success feedback');
  await browser.waitFor("document.querySelector('[aria-labelledby=\"wallet-balance-heading\"]')?.innerText.replace(/\\s+/g,' ').includes('7 Token')", 'updated wallet balance after claim');
  state = inspectWallet();
  const claims = state.transactions.filter((row) => row.type === 'WELCOME_GRANT' && row.amount === 2 && row.description === '[Klaim Harian] Jatah Token Gratis');
  assert.equal(state.balance, 7);
  assert.equal(claims.length, 1);
  results.push({ case: 'daily_claim_credits_two_tokens_once', passed: true, balance: state.balance, matchingClaims: claims.length });

  const allCreditsFilter = await browser.evaluate(`(()=>{
    const tab=[...document.querySelectorAll('[role=tab]')].find((item)=>item.innerText.trim()==='Token Masuk');
    if(!tab)return false;tab.click();return true;
  })()`);
  assert.equal(allCreditsFilter, true);
  await browser.waitFor("document.querySelector('[role=tab][aria-selected=true]')?.innerText.trim()==='Token Masuk'", 'incoming token ledger filter');
  await browser.waitFor("document.body.innerText.includes('Klaim Harian')", 'daily claim in wallet ledger');
  results.push({ case: 'incoming_ledger_filter_shows_daily_claim', passed: true });

  assert.equal(await browser.clickButton('Klaim Token Harian'), true);
  await browser.waitFor("document.querySelector('[role=alert]')?.innerText.includes('sudah mengklaim jatah token gratis')", 'repeat claim rejection feedback');
  state = inspectWallet();
  const claimCount = state.transactions.filter((row) => row.type === 'WELCOME_GRANT' && row.amount === 2 && row.description === '[Klaim Harian] Jatah Token Gratis').length;
  assert.equal(state.balance, 7);
  assert.equal(claimCount, 1);
  results.push({ case: 'same_day_repeat_claim_rejected_without_duplicate_credit', passed: true, balance: state.balance, matchingClaims: claimCount });
} catch (error) {
  results.push({ case: 'E2E-09', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanupUser();
    assert.equal(cleaned.remaining, false, 'disposable account deleted');
    assert.equal(cleaned.remainingTransactions, 0, 'wallet ledger rows deleted');
    results.push({ case: 'cleanup_disposable_account_and_ledger', passed: true, deleted: cleaned.deleted, accountRemains: cleaned.remaining, remainingTransactions: cleaned.remainingTransactions });
  } catch (error) {
    results.push({ case: 'cleanup_disposable_account_and_ledger', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-09', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
