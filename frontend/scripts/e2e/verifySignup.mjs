import assert from 'node:assert/strict';

const DEFAULT_BACKEND_URL = process.env.POLARIS_BACKEND_URL || 'http://localhost:5000';

export async function fetchCapturedEmailToken(email, type = 'verification', backendUrl = DEFAULT_BACKEND_URL) {
  const endpoint = `${backendUrl}/api/v1/auth/test-outbox?to=${encodeURIComponent(email)}&type=${encodeURIComponent(type)}`;
  const res = await fetch(endpoint);
  if (!res.ok) {
    throw new Error(`Capture outbox request failed (${res.status}). Ensure backend runs with EMAIL_TRANSPORT=capture and NODE_ENV!==production.`);
  }
  const data = await res.json();
  if (!data?.latest?.token) {
    throw new Error(`No captured ${type} email found for ${email}`);
  }
  return data.latest;
}

export async function registerAndVerifyViaCapture({
  browser,
  frontendUrl,
  name,
  email,
  password,
  backendUrl = DEFAULT_BACKEND_URL
}) {
  await browser.waitFor("Boolean(document.querySelector('#register-name'))", 'registration form');
  await browser.setValue('#register-name', name);
  await browser.setValue('#register-email', email);
  await browser.setValue('#register-password', password);
  assert.equal(await browser.clickButton('Daftar & Klaim 5 Token'), true, 'register action available');

  await browser.waitFor("document.body.innerText.includes('Periksa Kotak Masuk Email Anda')", 'check-inbox verification state');

  const captured = await fetchCapturedEmailToken(email, 'verification', backendUrl);
  await browser.navigate(`${frontendUrl}/verify-email?token=${encodeURIComponent(captured.token)}`);
}
