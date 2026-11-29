import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const runId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${runId}@polaris-test.local`;
const name = `E2E-10 ${runId}`;
const password = 'E2EtestPass123';
const results = [];
let browser;
const checkoutResponses = [];

function inspectOrder(orderId) {
  return backendResult(`import prisma from './src/config/prisma.js';
const order=await prisma.tokenOrder.findUnique({where:{id:process.argv[1]}});
const user=order?await prisma.user.findUnique({where:{id:order.userId},include:{wallet:true,transactions:true}}):null;
const output=order&&{order:{id:order.id,userId:order.userId,userEmail:user?.email,packageId:order.packageId,tokenAmount:order.tokenAmount,priceIdr:order.priceIdr,status:order.status,snapTokenPresent:Boolean(order.snapToken),demoFallback:Boolean(order.snapToken?.startsWith('DEMO-SNAP-TOKEN-')),snapRedirectUrl:order.snapRedirectUrl},walletBalance:user?.wallet?.balance,orderTransactions:user?.transactions.filter((row)=>row.referenceId===order.id).length??0};
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify(output));`, orderId);
}

function cleanupAccount() {
  return backendResult(`import prisma from './src/config/prisma.js';
const user=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const deleted=await prisma.user.deleteMany({where:{email:process.argv[1]}});
const remainingUser=await prisma.user.findUnique({where:{email:process.argv[1]},select:{id:true}});
const remainingOrders=user?await prisma.tokenOrder.count({where:{userId:user.id}}):0;
const remainingTransactions=user?await prisma.tokenTransaction.count({where:{userId:user.id}}):0;
await prisma.$disconnect();
console.log('RESULT '+JSON.stringify({deleted:deleted.count,remainingUser:Boolean(remainingUser),remainingOrders,remainingTransactions}));`, email);
}

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await browser.waitFor("Boolean(document.querySelector('#register-name'))", 'registration form');
  await browser.setValue('#register-name', name);
  await browser.setValue('#register-email', email);
  await browser.setValue('#register-password', password);
  assert.equal(await browser.clickButton('Daftar & Klaim 5 Token'), true);
  await browser.waitFor("location.pathname==='/dashboard'", 'registered dashboard');
  results.push({ case: 'disposable_engineer_registration', passed: true });

  await browser.navigate(`${frontendUrl}/billing`);
  await browser.waitFor("location.pathname==='/billing'&&document.querySelector('[aria-labelledby=\"packages-heading\"] [role=radiogroup]')", 'billing packages');
  await browser.waitFor("document.querySelector('[name=\"token-package\"]:checked')?.value==='PKG-25'", 'default studio package selection');
  await browser.waitFor("document.querySelector('[aria-labelledby=\"wallet-balance-heading\"]')?.innerText.includes('5')", 'initial wallet balance');
  results.push({ case: 'billing_shows_packages_and_unchanged_initial_wallet', passed: true, selectedPackage: 'PKG-25', initialBalance: 5 });

  browser.on('Network.responseReceived', ({ response }) => {
    if (response.url.includes('/payments/checkout')) checkoutResponses.push({ status: response.status, url: response.url });
  });
  assert.equal(await browser.clickButton('Lanjutkan ke Pembayaran Midtrans'), true);
  await browser.waitFor("document.body.innerText.toLowerCase().includes('menunggu pembayaran midtrans')", 'pending checkout preview');
  await browser.waitFor("Boolean(document.querySelector('a[href^=\"https://app.sandbox.midtrans.com/\"]')) && document.body.innerText.includes('Periksa Status Pembayaran')", 'sandbox redirect link and status button');
  const orderId = await browser.evaluate("document.body.innerText.match(/POLARIS-\\d+-\\d+/)?.[0]||null");
  assert.ok(orderId, 'created order ID is visible in the checkout preview');
  const persisted = inspectOrder(orderId);
  assert.ok(persisted?.order, 'checkout order persisted in PostgreSQL');
  assert.equal(persisted.order.userEmail, email);
  assert.equal(persisted.order.packageId, 'PKG-25');
  assert.equal(persisted.order.tokenAmount, 25);
  assert.equal(persisted.order.priceIdr, 50000);
  assert.equal(persisted.order.status, 'PENDING');
  assert.equal(persisted.order.snapTokenPresent, true);
  assert.match(persisted.order.snapRedirectUrl, /^https:\/\/app\.sandbox\.midtrans\.com\//);
  results.push({ case: 'checkout_persists_pending_order_and_sandbox_redirect', passed: true, orderId, packageId: persisted.order.packageId, tokenAmount: persisted.order.tokenAmount, priceIdr: persisted.order.priceIdr, status: persisted.order.status, demoFallback: persisted.order.demoFallback });

  assert.equal(persisted.walletBalance, 5, 'creating an order must not credit tokens');
  assert.equal(persisted.orderTransactions, 0, 'pending order must not create a token ledger entry');
  results.push({ case: 'pending_order_does_not_credit_wallet_or_settle', passed: true, walletBalance: persisted.walletBalance, relatedLedgerRows: persisted.orderTransactions });
} catch (error) {
  const pageDiagnostics = await browser?.evaluate("({path:location.pathname,body:document.body.innerText.slice(-1400),checkoutRequests:performance.getEntriesByType('resource').map(({name})=>name).filter((name)=>name.includes('/payments/checkout'))})").catch(() => null);
  results.push({ case: 'E2E-10', passed: false, error: error.stack || String(error), checkoutResponses, pageDiagnostics });
} finally {
  try {
    const cleanup = cleanupAccount();
    assert.equal(cleanup.remainingUser, false, 'disposable user deleted');
    assert.equal(cleanup.remainingOrders, 0, 'cascaded token orders deleted');
    assert.equal(cleanup.remainingTransactions, 0, 'wallet ledger rows deleted');
    results.push({ case: 'cleanup_disposable_account_and_order', passed: true, ...cleanup });
  } catch (error) {
    results.push({ case: 'cleanup_disposable_account_and_order', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-10', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
