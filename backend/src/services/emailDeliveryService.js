import { Resend } from 'resend';

const MAX_CAPTURED_EMAILS = 200;
const capturedEmails = [];
let testResendClient = null;
let cachedResendClient = null;
let cachedApiKey = null;

function isTestProcess() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.includes('--test')
  );
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getAppBaseUrl() {
  const raw = process.env.APP_BASE_URL || process.env.CLIENT_URL || 'http://localhost:5173';
  return raw.replace(/\/+$/, '');
}

function getFromAddress() {
  return process.env.RESEND_FROM_EMAIL || 'Polaris Audio <onboarding@resend.dev>';
}

function shouldUseCaptureMode() {
  const transport = (process.env.EMAIL_TRANSPORT || '').trim().toLowerCase();
  if (transport === 'capture') return process.env.NODE_ENV !== 'production';
  if (transport === 'resend') return false;
  if (process.env.NODE_ENV === 'production') return false;
  return isTestProcess() && !process.env.RESEND_API_KEY;
}

function resolveResendClient() {
  if (testResendClient) return testResendClient;
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) return null;
  if (cachedResendClient && cachedApiKey === apiKey) {
    return cachedResendClient;
  }
  cachedApiKey = apiKey;
  cachedResendClient = new Resend(apiKey);
  return cachedResendClient;
}

async function dispatchTransactionalEmail({ type, to, name, token, url, subject, html, text }) {
  const normalizedTo = String(to || '').trim().toLowerCase();

  if (shouldUseCaptureMode()) {
    const entry = {
      id: `capture-${Date.now()}-${capturedEmails.length + 1}`,
      type,
      to: normalizedTo,
      name: name || '',
      token,
      url,
      subject,
      html,
      text,
      sentAt: new Date().toISOString()
    };
    capturedEmails.push(entry);
    if (capturedEmails.length > MAX_CAPTURED_EMAILS) {
      capturedEmails.shift();
    }
    return entry;
  }

  const client = resolveResendClient();
  if (!client) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Konfigurasi RESEND_API_KEY belum tersedia untuk mengirim email');
    }
    const devEntry = {
      id: `dev-console-${Date.now()}`,
      type,
      to: normalizedTo,
      name: name || '',
      token,
      url,
      subject,
      html,
      text,
      sentAt: new Date().toISOString()
    };
    console.warn(`[EmailDeliveryService DEV Fallback] ${type} -> ${normalizedTo}: ${url}`);
    return devEntry;
  }

  const response = await client.emails.send({
    from: getFromAddress(),
    to: [normalizedTo],
    subject,
    html,
    text
  });

  if (response?.error) {
    throw new Error(response.error.message || 'Gagal mengirim email melalui Resend');
  }

  return {
    id: response?.data?.id || 'resend-sent',
    type,
    to: normalizedTo,
    url
  };
}

export class EmailDeliveryService {
  static async sendVerificationEmail({ to, name, token }) {
    const url = `${getAppBaseUrl()}/verify-email?token=${encodeURIComponent(token)}`;
    const safeName = escapeHtml(name || 'Audio Engineer');
    const subject = 'Verifikasi Email Akun Polaris Audio Anda';
    const html = `
      <div style="font-family: sans-serif; color: #111111; line-height: 1.6;">
        <h2>Halo ${safeName},</h2>
        <p>Terima kasih telah mendaftar di <strong>Polaris Audio</strong>.</p>
        <p>Klik tautan berikut dalam 60 menit untuk mengaktifkan akun dan mengklaim kuota <strong>5 Token Polaris</strong> Anda:</p>
        <p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#20afff;color:#111111;font-weight:bold;text-decoration:none;border:2px solid #111111;">Verifikasi Email &amp; Aktifkan Akun</a></p>
        <p>Atau salin tautan ini: ${escapeHtml(url)}</p>
      </div>
    `.trim();
    const text = `Halo ${name || 'Audio Engineer'},\n\nVerifikasi akun Polaris Audio Anda dalam 60 menit melalui tautan berikut:\n${url}\n`;

    return dispatchTransactionalEmail({
      type: 'verification',
      to,
      name,
      token,
      url,
      subject,
      html,
      text
    });
  }

  static async sendPasswordResetEmail({ to, name, token }) {
    const url = `${getAppBaseUrl()}/login?resetToken=${encodeURIComponent(token)}`;
    const safeName = escapeHtml(name || 'Audio Engineer');
    const subject = 'Permintaan Pemulihan Kata Sandi Polaris Audio';
    const html = `
      <div style="font-family: sans-serif; color: #111111; line-height: 1.6;">
        <h2>Halo ${safeName},</h2>
        <p>Kami menerima permintaan pengaturan ulang kata sandi akun <strong>Polaris Audio</strong> Anda.</p>
        <p>Klik tautan berikut dalam 60 menit untuk mengatur kata sandi baru:</p>
        <p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#ffda40;color:#111111;font-weight:bold;text-decoration:none;border:2px solid #111111;">Atur Ulang Kata Sandi</a></p>
        <p>Atau salin tautan ini: ${escapeHtml(url)}</p>
        <p>Jika Anda tidak meminta pemulihan kata sandi, abaikan email ini.</p>
      </div>
    `.trim();
    const text = `Halo ${name || 'Audio Engineer'},\n\nAtur ulang kata sandi Polaris Audio Anda dalam 60 menit melalui tautan berikut:\n${url}\n`;

    return dispatchTransactionalEmail({
      type: 'reset',
      to,
      name,
      token,
      url,
      subject,
      html,
      text
    });
  }

  static isCaptureEnabled() {
    return shouldUseCaptureMode();
  }

  static getCapturedEmails({ to, type } = {}) {
    const normalizedTo = to ? String(to).trim().toLowerCase() : null;
    return capturedEmails.filter((entry) => {
      if (normalizedTo && entry.to !== normalizedTo) return false;
      if (type && entry.type !== type) return false;
      return true;
    });
  }

  static getLastCapturedEmail(filter = {}) {
    const matches = this.getCapturedEmails(filter);
    return matches.length > 0 ? matches[matches.length - 1] : null;
  }

  static clearCapturedEmails() {
    capturedEmails.length = 0;
  }

  static _setResendClientForTest(client) {
    testResendClient = client;
  }
}
