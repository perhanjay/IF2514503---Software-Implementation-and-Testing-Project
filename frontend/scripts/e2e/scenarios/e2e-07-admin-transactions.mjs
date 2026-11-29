import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const adminEmail = process.env.POLARIS_E2E_ADMIN_EMAIL;
const adminPassword = process.env.POLARIS_E2E_ADMIN_PASSWORD;
const runId = randomUUID().slice(0, 8);
const targetEmail = `e2e-harness-${Date.now()}-${runId}@polaris-test.local`;
const targetName = `E2E-07 ${runId}`;
const targetPassword = 'E2EtestPass123';
const transactionDescription = `E2E-07 audit-filter ${runId}`;
const results = [];
let engineerBrowser;
let adminBrowser;

if (!adminEmail || !adminPassword) {
  console.error('E2E-07 requires POLARIS_E2E_ADMIN_EMAIL and POLARIS_E2E_ADMIN_PASSWORD.');
  process.exit(2);
}

function seedTransaction() {
  return backendResult(`import prisma from './src/config/prisma.js';
import { WalletService } from './src/services/walletService.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]}});
if(!user) throw new Error('disposable audit user was not created');
const result=await WalletService.creditToken(user.id,2,'TOPUP',process.argv[2]);
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({userId:user.id,balance:result.wallet.balance,amount:result.transaction.amount,type:result.transaction.type,description:result.transaction.description,referenceId:result.transaction.referenceId}));`, targetEmail, transactionDescription);
}

function inspectTarget() {
  return backendResult(`import prisma from './src/config/prisma.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]},include:{wallet:true,transactions:true}});
const output=user&&{status:user.status,balance:user.wallet?.balance,transactions:user.transactions.map(({amount,type,description,referenceId})=>({amount,type,description,referenceId}))};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, targetEmail);
}

function cleanupTarget() {
  return backendResult(`import prisma from './src/config/prisma.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const deleted=await prisma.user.deleteMany({where:{email:process.argv[1]}});
const remaining=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const remainingTransactions=user?await prisma.tokenTransaction.count({where:{userId:user.id}}):0;
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deleted:deleted.count,remaining:Boolean(remaining),remainingTransactions}));`, targetEmail);
}

async function loginAdmin() {
  await adminBrowser.waitFor("Boolean(document.querySelector('#login-email'))", 'admin login form');
  await adminBrowser.setValue('#login-email', adminEmail);
  await adminBrowser.setValue('#login-password', adminPassword);
  assert.equal(await adminBrowser.clickButton('Masuk ke Sistem'), true);
  await adminBrowser.waitFor("location.pathname==='/admin/users'&&JSON.parse(localStorage.getItem('polaris_user')||'null')?.role==='ADMIN'", 'admin session');
}

try {
  engineerBrowser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await engineerBrowser.waitFor("Boolean(document.querySelector('#register-name'))", 'engineer registration form');
  await engineerBrowser.setValue('#register-name', targetName);
  await engineerBrowser.setValue('#register-email', targetEmail);
  await engineerBrowser.setValue('#register-password', targetPassword);
  assert.equal(await engineerBrowser.clickButton('Daftar & Klaim 5 Token'), true);
  await engineerBrowser.waitFor("location.pathname==='/dashboard'", 'registered engineer dashboard');
  const registered = await inspectTarget();
  assert.equal(registered.status, 'ACTIVE');
  assert.equal(registered.balance, 5);
  results.push({ case: 'disposable_engineer_and_welcome_grant', passed: true, balance: registered.balance });

  const seeded = seedTransaction();
  assert.equal(seeded.type, 'TOPUP');
  assert.equal(seeded.amount, 2);
  assert.equal(seeded.balance, 7);
  assert.equal(seeded.description, transactionDescription);
  const persisted = inspectTarget();
  assert.equal(persisted.transactions.filter((row) => row.type === 'TOPUP' && row.amount === 2 && row.description === transactionDescription).length, 1);
  results.push({ case: 'seeded_ledger_entry_is_persisted', passed: true, amount: seeded.amount, balance: seeded.balance, matchingEntries: 1 });

  adminBrowser = await ChromiumSession.launch(`${frontendUrl}/login`);
  await loginAdmin();
  await adminBrowser.navigate(`${frontendUrl}/admin/transactions`);
  await adminBrowser.waitFor("location.pathname==='/admin/transactions'&&document.body.innerText.includes('Audit Transaksi Token')", 'admin transaction audit page');
  results.push({ case: 'authorized_admin_can_open_transaction_audit', passed: true });

  await adminBrowser.setValue('input[aria-label="Cari transaksi token"]', transactionDescription);
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify(transactionDescription)})&&document.body.innerText.includes(${JSON.stringify(targetEmail)})`, 'matching ledger row after search');
  const apiSearch = await adminBrowser.evaluate(`(async()=>{
    const token=localStorage.getItem('polaris_token');
    const query=new URLSearchParams({q:${JSON.stringify(transactionDescription)},page:'1',limit:'20'});
    const response=await fetch('/api/v1/admin/transactions?'+query,{headers:{Authorization:'Bearer '+token}});
    const body=await response.json();
    return {status:response.status,total:body.pagination?.total,rows:(body.transactions||[]).map(({amount,type,description,user})=>({amount,type,description,email:user?.email}))};
  })()`);
  assert.equal(apiSearch.status, 200);
  assert.equal(apiSearch.total, 1);
  assert.deepEqual(apiSearch.rows, [{ amount: 2, type: 'TOPUP', description: transactionDescription, email: targetEmail }]);
  results.push({ case: 'description_search_matches_exact_database_transaction', passed: true, status: apiSearch.status, matchingRows: apiSearch.total, amount: apiSearch.rows[0].amount });

  assert.equal(await adminBrowser.clickButton('Top-Up'), true);
  await adminBrowser.waitFor("document.querySelector('[aria-label=\"Filter tipe transaksi\"] button[aria-pressed=true]')?.innerText.trim()==='Top-Up'", 'TOPUP filter selected');
  await adminBrowser.waitFor(`document.body.innerText.includes(${JSON.stringify(transactionDescription)})`, 'matching TOPUP remains visible');
  const filterState = await adminBrowser.evaluate(`({selected:document.querySelector('[aria-label="Filter tipe transaksi"] button[aria-pressed="true"]')?.innerText.trim(),search:document.querySelector('input[aria-label="Cari transaksi token"]')?.value})`);
  assert.equal(filterState.selected, 'Top-Up');
  assert.equal(filterState.search, transactionDescription);
  results.push({ case: 'type_filter_combines_with_search', passed: true, type: filterState.selected, searchRetained: true });

  assert.equal(await adminBrowser.clickButton('Detail Pengguna'), true);
  await adminBrowser.waitFor(`document.querySelector('[aria-label="Ringkasan Pengguna"]')?.innerText.includes(${JSON.stringify(targetEmail)})&&document.querySelector('[aria-labelledby="token-adjustment-heading"]')&&document.querySelector('[aria-labelledby="user-ledger-heading"]')`, 'loaded account detail drawer from transaction row');
  const drawerState = await adminBrowser.evaluate(`({
    hasAdjustmentSection:document.body.innerText.toLowerCase().includes('penyesuaian saldo token'),
    balanceText:document.querySelector('[aria-label="Ringkasan Pengguna"]')?.innerText.replace(/\\s+/g,' ').trim(),
    hasLedger:document.body.innerText.includes(${JSON.stringify(transactionDescription)})
  })`);
  assert.equal(drawerState.hasAdjustmentSection, true);
  assert.match(drawerState.balanceText, /Saldo Token 7 Token/i);
  assert.equal(drawerState.hasLedger, true);
  results.push({ case: 'transaction_user_link_opens_matching_account_drawer', passed: true, drawerBalance: 7 });
  assert.equal(await adminBrowser.clickButton('Tutup'), true);

  assert.equal(await adminBrowser.clickButton('Pemakaian'), true);
  await adminBrowser.waitFor("document.querySelector('[aria-label=\"Filter tipe transaksi\"] button[aria-pressed=true]')?.innerText.trim()==='Pemakaian'", 'DEDUCTION filter selected');
  await adminBrowser.waitFor("document.body.innerText.includes('Tidak ada transaksi ditemukan')", 'empty filtered result');
  results.push({ case: 'unmatched_type_shows_empty_state', passed: true, type: 'DEDUCTION' });

  assert.equal(await adminBrowser.clickButton('Reset Filter'), true);
  await adminBrowser.waitFor("document.querySelector('[aria-label=\"Filter tipe transaksi\"] button[aria-pressed=true]')?.innerText.trim()==='Semua'&&document.querySelector('input[aria-label=\"Cari transaksi token\"]')?.value===''", 'reset clears query and type filter');
  results.push({ case: 'reset_filter_clears_search_and_type', passed: true });
} catch (error) {
  results.push({ case: 'E2E-07', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanupTarget();
    assert.equal(cleaned.remaining, false, 'disposable engineer account deleted');
    assert.equal(cleaned.remainingTransactions, 0, 'disposable engineer ledger rows deleted');
    results.push({ case: 'cleanup_disposable_account_and_ledger', passed: true, deleted: cleaned.deleted, accountRemains: cleaned.remaining, remainingTransactions: cleaned.remainingTransactions });
  } catch (error) {
    results.push({ case: 'cleanup_disposable_account_and_ledger', passed: false, error: String(error) });
  }
  await engineerBrowser?.close();
  await adminBrowser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-07', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
