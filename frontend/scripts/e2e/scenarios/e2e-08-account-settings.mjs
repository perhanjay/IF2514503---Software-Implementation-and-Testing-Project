import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChromiumSession } from '../chromium.mjs';
import { backendResult } from '../backend.mjs';
import { registerAndVerifyViaCapture } from '../verifySignup.mjs';

const frontendUrl = process.env.POLARIS_FRONTEND_URL || 'http://localhost:5174';
const runId = randomUUID().slice(0, 8);
const email = `e2e-harness-${Date.now()}-${runId}@polaris-test.local`;
const initialName = `E2E-08 ${runId}`;
const updatedName = `E2E-08 Updated ${runId}`;
const initialPassword = 'E2EtestPass123';
const wrongPassword = 'WrongTestPass321';
const updatedPassword = 'E2EupdatedPass456';
const results = [];
let browser;
let originalToken;
let userId;

function inspectUser() {
  return backendResult(`import bcrypt from 'bcryptjs';
import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1], password=process.argv[2];
const user=await prisma.user.findUnique({where:{email},include:{wallet:true}});
const output=user&&{id:user.id,name:user.name,status:user.status,balance:user.wallet?.balance,newPasswordMatches:await bcrypt.compare(password,user.passwordHash),revocationKey:await redis.get('user:passwordChangedAt:'+user.id)};
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify(output));`, email, updatedPassword);
}

function cleanupUser() {
  return backendResult(`import prisma from './src/config/prisma.js';
import redis from './src/config/redis.js';
const email=process.argv[1];
const user=await prisma.user.findUnique({where:{email},select:{id:true}});
if(user) await redis.del('user:passwordChangedAt:'+user.id);
const deleted=await prisma.user.deleteMany({where:{email}});
const remaining=await prisma.user.findUnique({where:{email},select:{id:true}});
const revocationKey=user?await redis.get('user:passwordChangedAt:'+user.id):null;
await prisma.$disconnect();await redis.quit();
console.log('RESULT '+JSON.stringify({deleted:deleted.count,remaining:Boolean(remaining),revocationKeyRemains:revocationKey!==null}));`, email);
}

async function attemptLogin(password) {
  return browser.evaluate(`(async()=>{
    const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:${JSON.stringify(email)},password:${JSON.stringify(password)}})});
    let body={};try{body=await response.json()}catch{}
    return {status:response.status,token:body.token||null,role:body.user?.role||null};
  })()`);
}

async function setPasswordInputs({ current, next, confirm }) {
  return browser.evaluate(`(()=>{
    const dialog=document.querySelector('[role="dialog"][aria-label="Pengaturan Akun"]');
    if(!dialog)return false;
    const inputs=[...dialog.querySelectorAll('input[type="password"]')];
    if(inputs.length!==3)return false;
    const values=${JSON.stringify([current,next,confirm])};
    inputs.forEach((input,index)=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,values[index]);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
    });
    return true;
  })()`);
}

try {
  browser = await ChromiumSession.launch(`${frontendUrl}/register`);
  await registerAndVerifyViaCapture({
    browser,
    frontendUrl,
    name: initialName,
    email,
    password: initialPassword
  });
  await browser.waitFor("location.pathname==='/dashboard'&&localStorage.getItem('polaris_token')", 'registered engineer session');
  const registered = await browser.evaluate(`({token:localStorage.getItem('polaris_token'),user:JSON.parse(localStorage.getItem('polaris_user')||'null'),balance:localStorage.getItem('polaris_wallet_balance')})`);
  originalToken = registered.token;
  userId = registered.user.id;
  assert.equal(registered.user.email, email);
  assert.equal(registered.user.name, initialName);
  assert.equal(registered.balance, '5');
  results.push({ case: 'register_disposable_account', passed: true, startingBalance: Number(registered.balance) });

  assert.equal(await browser.evaluate("(()=>{const button=document.querySelector('button[aria-haspopup=\"menu\"]');if(!button)return false;button.click();return true})()"), true);
  await browser.waitFor("document.querySelector('[role=menu] button[role=menuitem]')?.innerText.includes('Pengaturan Akun')", 'account settings menu');
  assert.equal(await browser.clickButton('Pengaturan Akun'), true);
  await browser.waitFor("document.querySelector('[role=dialog][aria-label=\"Pengaturan Akun\"] input[type=text]')", 'profile settings dialog');
  const emailIsImmutable = await browser.evaluate("document.querySelector('[role=dialog][aria-label=\"Pengaturan Akun\"] input[type=email]')?.disabled===true");
  assert.equal(emailIsImmutable, true);
  results.push({ case: 'account_settings_opens_and_email_is_read_only', passed: true });

  assert.equal(await browser.setValue('[role="dialog"][aria-label="Pengaturan Akun"] input[type="text"]', '   '), true);
  assert.equal(await browser.clickButton('Simpan Profil'), true);
  await browser.waitFor("document.querySelector('[role=dialog]')?.innerText.includes('Nama lengkap wajib diisi')", 'blank profile name validation');
  results.push({ case: 'blank_profile_name_rejected', passed: true });

  assert.equal(await browser.setValue('[role="dialog"][aria-label="Pengaturan Akun"] input[type="text"]', updatedName), true);
  assert.equal(await browser.clickButton('Simpan Profil'), true);
  await browser.waitFor("document.querySelector('[role=dialog]')?.innerText.includes('Profil berhasil diperbarui')&&JSON.parse(localStorage.getItem('polaris_user')||'null')?.name", 'profile update success');
  const clientProfile = await browser.evaluate("JSON.parse(localStorage.getItem('polaris_user')||'null')?.name");
  assert.equal(clientProfile, updatedName);
  const profileState = inspectUser();
  assert.equal(profileState.name, updatedName);
  assert.equal(profileState.balance, 5);
  results.push({ case: 'profile_update_persists_in_database_and_client', passed: true, updatedName, balance: profileState.balance });

  assert.equal(await browser.clickButton('Ubah Kata Sandi'), true);
  await browser.waitFor("document.querySelector('[role=dialog] input[type=password]')", 'password change form');
  assert.equal(await setPasswordInputs({ current: wrongPassword, next: updatedPassword, confirm: updatedPassword }), true);
  assert.equal(await browser.clickButton('Perbarui Kata Sandi'), true);
  await browser.waitFor("document.querySelector('[role=dialog]')?.innerText.includes('Kata sandi saat ini salah')", 'wrong current password rejected');
  const oldPasswordAfterRejectedAttempt = await attemptLogin(initialPassword);
  assert.equal(oldPasswordAfterRejectedAttempt.status, 200);
  results.push({ case: 'wrong_current_password_rejected_without_mutation', passed: true, oldPasswordStillWorks: true });

  assert.equal(await setPasswordInputs({ current: initialPassword, next: updatedPassword, confirm: updatedPassword }), true);
  assert.equal(await browser.clickButton('Perbarui Kata Sandi'), true);
  await browser.waitFor("document.querySelector('[role=dialog]')?.innerText.includes('Kata sandi berhasil diperbarui')", 'password change success notice');
  await browser.waitFor("location.pathname==='/login'&&!localStorage.getItem('polaris_token')", 'automatic logout after password change', 15_000);
  const oldTokenStatus = await browser.evaluate(`(async()=>{
    const response=await fetch('/api/v1/auth/me',{headers:{Authorization:'Bearer '+${JSON.stringify(originalToken)}}});
    return response.status;
  })()`);
  assert.equal(oldTokenStatus, 401);
  const oldPasswordLogin = await attemptLogin(initialPassword);
  assert.equal(oldPasswordLogin.status, 401);
  const newPasswordLogin = await attemptLogin(updatedPassword);
  assert.equal(newPasswordLogin.status, 200);
  assert.ok(newPasswordLogin.token);
  assert.equal(newPasswordLogin.role, 'AUDIO_ENGINEER');
  const newTokenStatus = await browser.evaluate(`(async()=>{
    const response=await fetch('/api/v1/auth/me',{headers:{Authorization:'Bearer '+${JSON.stringify(newPasswordLogin.token)}}});
    return response.status;
  })()`);
  assert.equal(newTokenStatus, 200);
  const finalUser = inspectUser();
  assert.equal(finalUser.name, updatedName);
  assert.equal(finalUser.newPasswordMatches, true);
  assert.ok(finalUser.revocationKey);
  results.push({ case: 'password_change_revokes_old_session_and_rotates_credentials', passed: true, oldTokenStatus, oldPasswordStatus: oldPasswordLogin.status, newPasswordStatus: newPasswordLogin.status, newTokenStatus, redisRevocationKeyPresent: true });
} catch (error) {
  results.push({ case: 'E2E-08', passed: false, error: error.stack || String(error) });
} finally {
  try {
    const cleaned = cleanupUser();
    assert.equal(cleaned.remaining, false, 'disposable account deleted');
    assert.equal(cleaned.revocationKeyRemains, false, 'disposable revocation key deleted');
    results.push({ case: 'cleanup_account_and_revocation_key', passed: true, deleted: cleaned.deleted, accountRemains: cleaned.remaining, revocationKeyRemains: cleaned.revocationKeyRemains });
  } catch (error) {
    results.push({ case: 'cleanup_account_and_revocation_key', passed: false, error: String(error) });
  }
  await browser?.close();
}

console.log(JSON.stringify({ scenario: 'E2E-08', results }, null, 2));
if (results.some((result) => !result.passed)) process.exitCode = 1;
