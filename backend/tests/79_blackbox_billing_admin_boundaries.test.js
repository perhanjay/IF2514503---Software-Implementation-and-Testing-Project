import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { getJwtSecret } from '../src/config/jwt.js';
import prisma from '../src/config/prisma.js';
import redis from '../src/config/redis.js';
import { createTestUser } from './helpers/testDb.js';

const users = [];
let engineer;
let admin;
let other;
let token;
let adminToken;

before(async () => {
  ({ user: engineer } = await createTestUser({ balance: 5 }));
  users.push(engineer.id);
  ({ user: admin } = await createTestUser({ role: 'ADMIN' }));
  users.push(admin.id);
  ({ user: other } = await createTestUser());
  users.push(other.id);
  token = jwt.sign({ userId: engineer.id }, getJwtSecret());
  adminToken = jwt.sign({ userId: admin.id }, getJwtSecret());
});

after(async () => {
  try {
    await prisma.tokenOrder.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  } finally {
    if (redis.status === 'ready') await redis.quit();
    await prisma.$disconnect();
  }
});

describe('POST /api/v1/payments/checkout', () => {
  for (const [name, body] of [
    ['packageId tidak dikirim', {}],
    ['packageId berupa angka', { packageId: 10 }],
    ['packageId berupa daftar', { packageId: ['PKG-10'] }],
    ['packageId hanya spasi', { packageId: '   ' }],
    ['packageId di luar katalog', { packageId: 'PKG-NOT-LISTED' }]
  ]) {
    it(`menolak ${name} dengan HTTP 400 tanpa membuat order`, async () => {
      const res = await request(app).post('/api/v1/payments/checkout')
        .set('Authorization', `Bearer ${token}`).send(body).expect(400);
      assert.equal(res.body.error, 'Paket token tidak valid');
      assert.equal(await prisma.tokenOrder.count({ where: { userId: engineer.id } }), 0);
    });
  }
});

describe('GET /api/v1/payments/orders/:id/status', () => {
  let orderId;

  before(async () => {
    const order = await prisma.tokenOrder.create({ data: {
      id: `POLARIS-TEST-${randomUUID()}`, userId: other.id, packageId: 'PKG-10',
      tokenAmount: 10, priceIdr: 25000, status: 'EXPIRED'
    } });
    orderId = order.id;
  });

  it('mengembalikan HTTP 404 untuk order yang belum pernah dibuat', async () => {
    const res = await request(app).get(`/api/v1/payments/orders/POLARIS-TEST-${randomUUID()}/status`)
      .set('Authorization', `Bearer ${token}`).expect(404);
    assert.equal(res.body.error, 'Order tidak ditemukan');
  });

  it('mengembalikan HTTP 403 untuk order milik pengguna lain', async () => {
    const res = await request(app).get(`/api/v1/payments/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`).expect(403);
    assert.equal(res.body.error, 'Akses ditolak');
    assert.equal(res.body.status, undefined);
  });

  it('mempertahankan status EXPIRED tanpa kredit token bagi pemilik dengan HTTP 200', async () => {
    const ownerToken = jwt.sign({ userId: other.id }, getJwtSecret());
    const res = await request(app).get(`/api/v1/payments/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${ownerToken}`).expect(200);
    assert.equal(res.body.status, 'EXPIRED');
    assert.equal(await prisma.tokenTransaction.count({ where: { referenceId: orderId } }), 0);
  });
});

describe('POST /api/v1/admin/users/:id/tokens', () => {
  const valid = { amount: 1, type: 'TOPUP', description: 'Uji batas token' };
  for (const [name, patch, message] of [
    ['amount nol', { amount: 0 }, /bilangan bulat positif/],
    ['amount negatif', { amount: -1 }, /bilangan bulat positif/],
    ['amount pecahan', { amount: 1.5 }, /bilangan bulat positif/],
    ['amount numerik dalam string', { amount: '1' }, /bilangan bulat positif/],
    ['tipe di luar enum penyesuaian', { type: 'WELCOME_GRANT' }, /Tipe penyesuaian token tidak valid/],
    ['deskripsi empat karakter sesudah trim', { description: ' lima ' }, /minimal 5 karakter/],
    ['pemotongan satu token melebihi saldo', { type: 'DEDUCTION', amount: 6 }, /Saldo token tidak mencukupi/]
  ]) {
    it(`menolak ${name} dengan HTTP 400 tanpa mengubah saldo atau ledger`, async () => {
      const res = await request(app).post(`/api/v1/admin/users/${engineer.id}/tokens`)
        .set('Authorization', `Bearer ${adminToken}`).send({ ...valid, ...patch }).expect(400);
      assert.match(res.body.error, message);
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: engineer.id } });
      assert.equal(wallet.balance, 5);
      assert.equal(await prisma.tokenTransaction.count({ where: { userId: engineer.id } }), 0);
    });
  }

  it('mengembalikan HTTP 404 ketika ID pengguna yang valid tidak terdaftar', async () => {
    const res = await request(app).post(`/api/v1/admin/users/${randomUUID()}/tokens`)
      .set('Authorization', `Bearer ${adminToken}`).send(valid).expect(404);
    assert.equal(res.body.error, 'Pengguna tidak ditemukan');
  });

  it('menerima deskripsi lima karakter dan pemotongan persis saldo dengan HTTP 200', async () => {
    const res = await request(app).post(`/api/v1/admin/users/${other.id}/tokens`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 5, type: 'DEDUCTION', description: ' batas ' }).expect(200);
    assert.equal(res.body.wallet.balance, 0);
    assert.deepEqual(await prisma.tokenTransaction.findMany({
      where: { userId: other.id }, select: { type: true, amount: true, description: true }
    }), [{ type: 'DEDUCTION', amount: -5, description: 'batas' }]);
  });
});
