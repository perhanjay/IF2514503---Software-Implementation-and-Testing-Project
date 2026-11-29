import midtransClient from 'midtrans-client';
import dotenv from 'dotenv';

dotenv.config();

export const MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY = 'SB-Mid-server-DemoPolarisAudioKey123';
export const MIDTRANS_DEMO_PLACEHOLDER_CLIENT_KEY = 'SB-Mid-client-DemoPolarisAudioKey123';

/**
 * Resolves the Midtrans server key, failing closed in production when unset or placeholder.
 * Midtrans Sandbox (MIDTRANS_IS_PRODUCTION=false) remains supported in all environments.
 */
export function getMidtransServerKey() {
  const configured = typeof process.env.MIDTRANS_SERVER_KEY === 'string'
    ? process.env.MIDTRANS_SERVER_KEY.trim()
    : '';

  if (process.env.NODE_ENV === 'production') {
    if (!configured || configured === MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY) {
      const err = new Error('Konfigurasi Midtrans server key belum tersedia');
      err.statusCode = 503;
      err.code = 'midtrans_misconfigured';
      throw err;
    }
    return configured;
  }

  return configured || MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY;
}

const configuredServerKey = typeof process.env.MIDTRANS_SERVER_KEY === 'string'
  ? process.env.MIDTRANS_SERVER_KEY.trim()
  : '';
const configuredClientKey = typeof process.env.MIDTRANS_CLIENT_KEY === 'string'
  ? process.env.MIDTRANS_CLIENT_KEY.trim()
  : '';

export const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: configuredServerKey || MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY,
  clientKey: configuredClientKey || MIDTRANS_DEMO_PLACEHOLDER_CLIENT_KEY
});

export const coreApi = new midtransClient.CoreApi({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: configuredServerKey || MIDTRANS_DEMO_PLACEHOLDER_SERVER_KEY,
  clientKey: configuredClientKey || MIDTRANS_DEMO_PLACEHOLDER_CLIENT_KEY
});

export const TOKEN_PACKAGES = [
  { id: 'PKG-10', name: 'Paket Starter', tokens: 10, priceIdr: 25000, description: '10 Token untuk perbaikan sesi, stem AI, splitter, dan laporan PDF' },
  { id: 'PKG-25', name: 'Paket Studio Pro', tokens: 25, priceIdr: 50000, description: '25 Token hemat untuk produksi multitrack studio' },
  { id: 'PKG-60', name: 'Paket Label Enterprise', tokens: 60, priceIdr: 100000, description: '60 Token kuota penuh untuk mixing engineer profesional' }
];
